use super::super::registry::{hash, Caller, Guest, NewShare, Reach, Refused, Way};
use super::*;

#[test]
fn after_somebody_was_thrown_out_the_common_token_takes_nobody_new() {
    let desk = desk();
    let (juno, _sora) = (desk.join(1, "Juno"), desk.join(2, "Sora"));
    let open = |desk: &Desk| desk.view().common.unwrap().open;
    let join = |desk: &Desk, n| desk.join_as(Some(&key(n)), Some("New")).err();
    assert!(open(&desk));
    desk.registry.kick(&desk.share_id, &juno.who.participant_id).unwrap();
    assert!(!open(&desk));
    assert_eq!([1, 2, 3].map(|n| join(&desk, n)), [Some(Refused::Token), None, Some(Refused::Closed)]);
    assert_eq!(desk.join_as(None, Some("New")).err(), Some(Refused::Closed), "nobody knows who that is");
    desk.invited("Mina");

    // Still so after a restart of the app. An earlier build did not save it.
    let saved = serde_json::to_string(&desk.registry.stored()).unwrap();
    let older = saved.replace(",\"open\":false", "");
    assert_ne!(older, saved);
    for (saved, expected) in [(saved, false), (older, true)] {
        let later = Registry::new();
        later.load(serde_json::from_str(&saved).unwrap());
        assert_eq!(later.states()[0].common.as_ref().unwrap().open, expected);
    }

    assert!(desk.registry.set_common_open(&desk.share_id, true) && open(&desk));
    assert_eq!([1, 3].map(|n| join(&desk, n)), [Some(Refused::Token), None], "who was thrown out stays out");
    assert!(desk.registry.set_common_open(&desk.share_id, false) && !open(&desk));
    desk.registry.create_common(new_share("t1", ""), None).unwrap();
    assert!(open(&desk), "a new token starts open");
    desk.registry.end_common(&desk.share_id);
    assert!(!desk.registry.set_common_open(&desk.share_id, true));

    // A revoke does the same, whether or not the guest's page is known, and wherever else it is in.
    let desk = self::desk();
    let never_came = desk.registry.create(new_share("t1", "Never")).unwrap();
    desk.registry.revoke(&desk.share_id, &never_came.invite_id);
    assert!(!open(&desk));
    desk.registry.set_common_open(&desk.share_id, true);
    let invite = desk.registry.create(new_share("t1", "Mina")).unwrap();
    let caller = Caller { token: invite.token.expose(), guest: Some(&key(5)), name: None };
    let mina = desk.registry.admit(&desk.share_id, caller, Way::Local).unwrap();
    let (same_page, sora) = (desk.join(5, "Somebody"), desk.join(6, "Sora"));
    assert!(desk.registry.revoke(&desk.share_id, &invite.invite_id));
    let ends = [&mina, &same_page, &sora].map(|guest| *guest.killed.borrow());
    assert_eq!(ends, [Some(EndReason::Revoked), Some(EndReason::Revoked), None]);
    assert_eq!((open(&desk), desk.view().participants.len()), (false, 1));
    desk.registry.set_common_open(&desk.share_id, true);
    assert_eq!(join(&desk, 5), Some(Refused::Token));
}

fn new_share<'a>(terminal_id: &'a str, guest_name: &'a str) -> NewShare<'a> {
    NewShare { terminal_id, tab_name: "api", cli_type: "claude", guest_name, reach: Reach::Local }
}

fn key(n: usize) -> String {
    format!("guest-key-of-g{n}-aaaaaaaaaa")
}

/// One share with a common token.
struct Desk {
    registry: Registry,
    share_id: String,
    token: String,
}

fn desk() -> Desk {
    let registry = Registry::new();
    registry.set_host_name("Host");
    let (share_id, token) = registry.create_common(new_share("t1", ""), None).unwrap();
    Desk { registry, share_id, token: token.expose().to_string() }
}

impl Desk {
    fn join_as(&self, key: Option<&str>, name: Option<&str>) -> Result<Guest, Refused> {
        self.registry.admit(&self.share_id, Caller { token: &self.token, guest: key, name }, Way::Local)
    }

    fn join(&self, n: usize, name: &str) -> Guest {
        self.join_as(Some(&key(n)), Some(name)).unwrap()
    }

    fn invited(&self, name: &str) -> Guest {
        let invite = self.registry.create(new_share("t1", name)).unwrap();
        self.registry.authenticate(&self.share_id, invite.token.expose()).unwrap()
    }

    fn view(&self) -> super::super::registry::ShareView {
        self.registry.states().remove(0)
    }

    fn waiting(&self, guest: &Guest) -> usize {
        self.view().participants.iter().find(|p| p.id == guest.who.participant_id).unwrap().waiting
    }
}

fn letters(guest: &mut Guest) -> Vec<ServerMsg> {
    std::iter::from_fn(|| guest.mail.try_recv().ok()).collect()
}

/// The answers among the letters, as (id, reason); no reason means yes.
fn answers(guest: &mut Guest) -> Vec<(String, Option<RefusedReason>)> {
    let answer = |msg| match msg {
        ServerMsg::Result { id, ok, reason, reference } => {
            assert_eq!((ok, reference.is_some()), (reason.is_none(), reason.is_none()));
            Some((id, reason))
        }
        _ => None,
    };
    letters(guest).into_iter().filter_map(answer).collect()
}

fn texts(guest: &mut Guest) -> Vec<String> {
    let text = |msg| if let ServerMsg::Chat { item } = msg { Some(item.text) } else { None };
    letters(guest).into_iter().filter_map(text).collect()
}

fn requests(events: &mut tokio::sync::broadcast::Receiver<ShareEvent>) -> Vec<GuestRequest> {
    let request = |event| if let ShareEvent::Request(request) = event { Some(request) } else { None };
    std::iter::from_fn(|| events.try_recv().ok()).filter_map(request).collect()
}

fn no(id: &str, reason: RefusedReason) -> (String, Option<RefusedReason>) {
    (id.to_string(), Some(reason))
}

fn yes(id: &str) -> (String, Option<RefusedReason>) {
    (id.to_string(), None)
}

#[test]
fn a_request_goes_to_the_app_and_the_guest_hears_what_it_said() {
    let desk = desk();
    let mut events = desk.registry.subscribe();
    let mut mina = desk.invited("Mina");
    let mut juno = desk.join(1, "Juno");
    desk.registry.request(mina.connection, "c1", "run it");
    assert_eq!(answers(&mut mina), [no("c1", RefusedReason::NotAllowed)], "off at first");
    assert!(requests(&mut events).is_empty());

    desk.registry.allow_requests(&desk.share_id, true).unwrap();
    assert!(mina.perm.borrow().request && desk.view().allow_requests);
    desk.registry.request(mina.connection, "c2", "run\r\nit");
    desk.registry.request(juno.connection, "c2", "and this");
    let asked = requests(&mut events);
    let author = |guest: &Guest, invite| RequestAuthor {
        id: guest.who.participant_id.clone(),
        name: guest.who.name.clone(),
        invite,
    };
    assert_eq!((asked[0].text.as_str(), &asked[0].author), ("run\nit", &author(&mina, "personal")));
    assert_eq!((asked[1].terminal_id.as_str(), &asked[1].author), ("t1", &author(&juno, "common")));
    let sent = serde_json::to_value(&asked[0]).unwrap();
    assert_eq!((&sent["via"], &sent["shareId"]), (&"web".into(), &desk.share_id.clone().into()));
    assert!(!format!("{asked:?}").contains("run"));
    assert!(answers(&mut mina).is_empty(), "nothing before the app has answered");
    assert_eq!(desk.waiting(&mina), 0, "the app counts it only once it has taken it");

    assert!(desk.registry.answer_request(&asked[0].request_id, None));
    assert!(!desk.registry.answer_request(&asked[0].request_id, None), "once");
    let told = letters(&mut mina);
    assert_eq!(told, [done("c2".into(), asked[0].request_id.clone())]);
    assert!(desk.registry.answer_request(&asked[1].request_id, Some(RefusedReason::NoAgent)));
    assert_eq!(answers(&mut juno), [no("c2", RefusedReason::NoAgent)]);
    assert_eq!((desk.waiting(&mina), desk.waiting(&juno)), (1, 0));
    desk.registry.request_done(&asked[0].request_id, Some(RefusedReason::Typing));
    desk.registry.request_done(&asked[0].request_id, Some(RefusedReason::Blocked));
    // The history may have no row of it, so the guest hears it here, and once.
    assert_eq!(answers(&mut mina), [no("c2", RefusedReason::Typing)]);
    assert_eq!((desk.waiting(&mina), answers(&mut juno)), (0, vec![]));
    assert!(!desk.registry.answer_request("no-such-request", None));
}

#[test]
fn nobody_answers_in_time_and_a_slot_is_not_held_for_ever() {
    let desk = desk();
    let mut events = desk.registry.subscribe();
    let mut mina = desk.invited("Mina");
    desk.registry.allow_requests(&desk.share_id, true).unwrap();
    let start = Instant::now();
    let after = |ms| start + Duration::from_millis(ms);
    desk.registry.request_at(mina.connection, "c1", "one", start);
    assert_eq!(desk.registry.tidy(after(2_999)), Some(after(3_000)));
    assert!(answers(&mut mina).is_empty());
    desk.registry.tidy(after(3_000));
    assert_eq!(answers(&mut mina), [no("c1", RefusedReason::NoWriter)]);
    let late = requests(&mut events).remove(0);
    assert!(!desk.registry.answer_request(&late.request_id, None), "too late");
    assert!(answers(&mut mina).is_empty());

    desk.registry.request_at(mina.connection, "c2", "two", after(5_000));
    let taken = requests(&mut events).remove(0);
    assert!(desk.registry.answer_request(&taken.request_id, None));
    // Two hours, as long as it may wait in the line of the app.
    assert_eq!(desk.registry.tidy(after(7_204_999)), Some(after(7_205_000)));
    assert_eq!((desk.waiting(&mina), desk.registry.shut(&desk.share_id, &taken.request_id)), (1, None));
    assert_eq!(desk.registry.tidy(after(7_205_000)), None);
    assert_eq!(desk.waiting(&mina), 0);
    assert_eq!(answers(&mut mina), [yes("c2"), no("c2", RefusedReason::Cancelled)]);
    assert_eq!(desk.registry.shut(&desk.share_id, &taken.request_id), Some(GateReason::Withdrawn));
}

/// Mina and Juno have one request each that the app took, and one it has not answered.
#[test]
fn a_request_that_was_taken_back_is_never_typed() {
    type Act = fn(&Desk, &str, &str);
    const BOTH: [bool; 2] = [true, true];
    let cases: [(&str, Act, TakenBack, [bool; 2]); 10] = [
        // One more invite, but for something else than what the host allowed requests for.
        ("new program", |d, _, _| {
            assert!(d.registry.create(NewShare { cli_type: "codex", ..new_share("t1", "Sora") }).is_ok());
        }, TakenBack::Changed, BOTH),
        ("wider", |d, _, _| {
            assert!(d.registry.create(NewShare { reach: Reach::Tunnel, ..new_share("t1", "Sora") }).is_ok());
            assert!(!d.view().allow_requests);
        }, TakenBack::Off, BOTH),
        ("kick", |d, _, juno| assert!(d.registry.kick(&d.share_id, juno).is_ok()), TakenBack::Removed, [false, true]),
        ("revoke", |d, mina, _| assert!(d.registry.revoke(&d.share_id, mina)), TakenBack::Removed, [true, false]),
        ("common off", |d, _, _| assert!(d.registry.end_common(&d.share_id)), TakenBack::Removed, [false, true]),
        ("renewed", |d, _, _| drop(d.registry.create_common(new_share("t1", ""), None)), TakenBack::Removed, [false, true]),
        ("off", |d, _, _| d.registry.allow_requests(&d.share_id, false).unwrap(), TakenBack::Off, BOTH),
        ("pause", |d, _, _| assert!(d.registry.pause(&d.share_id)), TakenBack::Paused, BOTH),
        ("end", |d, _, _| assert!(d.registry.end(&d.share_id)), TakenBack::Paused, BOTH),
        ("update", |d, _, _| assert!(d.registry.update(&d.share_id, "api", "codex", Reach::Local)), TakenBack::Changed, BOTH),
    ];
    for (what, act, why, gone) in cases {
        let desk = desk();
        let mut events = desk.registry.subscribe();
        let (mina, juno) = (desk.invited("Mina"), desk.join(1, "Juno"));
        let on = || desk.registry.allow_requests(&desk.share_id, true);
        on().unwrap();
        let mut ask = |guest: &Guest| {
            desk.registry.request(guest.connection, "c1", "x");
            requests(&mut events).remove(0).request_id
        };
        let taken = [ask(&mina), ask(&juno)];
        let open = [ask(&mina), ask(&juno)];
        for id in &taken {
            assert!(desk.registry.answer_request(id, None));
            assert_eq!(desk.registry.shut(&desk.share_id, id), None, "{what}");
        }
        let [mina_id, juno_id] = [&mina, &juno].map(|guest| guest.who.participant_id.clone());
        act(&desk, &mina_id, &juno_id);

        let lost: Vec<_> = taken.iter().zip(gone).filter(|(_, gone)| *gone).map(|(id, _)| id.clone()).collect();
        let told = |event| if let ShareEvent::Withdrawn(news) = event { Some(news) } else { None };
        let told: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).filter_map(told).collect();
        assert_eq!(told, [Withdrawn { share_id: desk.share_id.clone(), request_ids: lost, why }], "{what}");

        // Nor when the host allows requests again.
        desk.registry.resume(&desk.share_id);
        if on().is_err() {
            assert_eq!(desk.registry.shut(&desk.share_id, &taken[0]), Some(GateReason::Paused), "{what}");
        } else {
            for (id, gone) in taken.iter().zip(gone) {
                let expected = gone.then_some(GateReason::Withdrawn);
                assert_eq!(desk.registry.shut(&desk.share_id, id), expected, "{what}");
            }
        }
        for (id, gone) in open.iter().zip(gone) {
            assert_eq!(desk.registry.answer_request(id, None), !gone, "{what}: not answered before");
        }
    }
}

#[test]
fn whoever_a_reopened_door_lets_in_may_not_ask_until_the_host_says_so_again() {
    let desk = desk();
    let mut events = desk.registry.subscribe();
    let (mina, mut juno, sora) = (desk.invited("Mina"), desk.join(1, "Juno"), desk.join(2, "Sora"));
    desk.registry.allow_requests(&desk.share_id, true).unwrap();
    assert!(desk.registry.set_common_open(&desk.share_id, true));
    assert_eq!(desk.view().requests_from, RequestsFrom::All, "it was open");

    for (guest, id) in [(&mina, "c1"), (&juno, "c1"), (&juno, "c2")] {
        desk.registry.request(guest.connection, id, "x");
    }
    let asked: Vec<_> = requests(&mut events).into_iter().map(|r| r.request_id).collect();
    assert!(desk.registry.answer_request(&asked[0], None) && desk.registry.answer_request(&asked[1], None));
    desk.registry.kick(&desk.share_id, &sora.who.participant_id).unwrap();
    assert!(juno.perm.borrow().request, "the others are who they were");
    // The host said yes to everyone once more, and the look at the tab is not over yet.
    let look = desk.registry.before_allowing(&desk.share_id, RequestsFrom::All).unwrap().unwrap();

    assert!(desk.registry.set_common_open(&desk.share_id, true));
    assert_eq!((desk.view().allow_requests, desk.view().requests_from), (true, RequestsFrom::Personal));
    assert_eq!((mina.perm.borrow().request, juno.perm.borrow().request), (true, false));
    let over = [yes("c1"), no("c1", RefusedReason::Cancelled), no("c2", RefusedReason::NotAllowed)];
    assert_eq!(answers(&mut juno), over);
    let told = |event| if let ShareEvent::Withdrawn(news) = event { Some(news) } else { None };
    let told: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).filter_map(told).collect();
    let taken_back = Withdrawn { share_id: desk.share_id.clone(), request_ids: vec![asked[1].clone()], why: TakenBack::Off };
    assert_eq!(told, [taken_back]);
    assert_eq!(desk.registry.shut(&desk.share_id, &asked[0]), None);

    // The same person from another browser.
    let mut again = desk.join(3, "Sora");
    desk.registry.request(again.connection, "c1", "x");
    assert_eq!(answers(&mut again), [no("c1", RefusedReason::NotAllowed)]);
    let late = desk.registry.allow_requests_of(&desk.share_id, RequestsFrom::All, 100, look);
    assert_eq!(late, Err(TalkError::Cancelled));
    desk.registry.allow_requests(&desk.share_id, true).unwrap();
    assert!(again.perm.borrow().request);
}

#[test]
fn another_common_token_or_none_ends_the_yes_to_everyone() {
    type Act = fn(&Desk);
    let new_token: Act = |d| drop(d.registry.create_common(new_share("t1", ""), None).unwrap());
    let off: Act = |d| assert!(d.registry.end_common(&d.share_id));
    // What happens before the host says yes to everyone, and after.
    let cases: [(&str, Act, Act); 3] = [("off", |_| (), off), ("renewed", |_| (), new_token), ("the first", off, new_token)];
    for (what, before, act) in cases {
        let desk = desk();
        let mut events = desk.registry.subscribe();
        let mina = desk.invited("Mina");
        before(&desk);
        desk.registry.allow_requests(&desk.share_id, true).unwrap();
        desk.registry.request(mina.connection, "c1", "x");
        let asked = requests(&mut events).remove(0).request_id;
        assert!(desk.registry.answer_request(&asked, None));
        let look = desk.registry.before_allowing(&desk.share_id, RequestsFrom::All).unwrap().unwrap();

        act(&desk);
        let from = || (desk.view().allow_requests, desk.view().requests_from);
        assert_eq!(from(), (true, RequestsFrom::Personal), "{what}");
        assert!(mina.perm.borrow().request && desk.registry.shut(&desk.share_id, &asked).is_none(), "{what}");
        let late = desk.registry.allow_requests_of(&desk.share_id, RequestsFrom::All, 100, look);
        assert_eq!(late, Err(TalkError::Cancelled), "{what}");

        let (_, token) = desk.registry.create_common(new_share("t1", ""), None).unwrap();
        let caller = Caller { token: token.expose(), guest: Some(&key(1)), name: Some("Juno") };
        let mut juno = desk.registry.admit(&desk.share_id, caller, Way::Local).unwrap();
        desk.registry.request(juno.connection, "c1", "x");
        assert_eq!(answers(&mut juno), [no("c1", RefusedReason::NotAllowed)], "{what}");
    }
}

#[test]
fn three_may_wait_and_one_a_second_may_be_asked() {
    let desk = desk();
    let mut events = desk.registry.subscribe();
    let (mut mina, mut juno) = (desk.invited("Mina"), desk.join(1, "Juno"));
    desk.registry.allow_requests(&desk.share_id, true).unwrap();
    let start = Instant::now();
    let ask = |guest: &Guest, id: &str, text: &str, ms| {
        desk.registry.request_at(guest.connection, id, text, start + Duration::from_millis(ms));
    };
    for id in ["c1", "c2", "c3", "c4"] {
        ask(&mina, id, "x", 0);
    }
    assert_eq!(answers(&mut mina), [no("c4", RefusedReason::Rate)]);
    ask(&mina, "c5", "x", 1_000);
    assert_eq!(answers(&mut mina), [no("c5", RefusedReason::QueueFull)]);
    ask(&juno, "c1", "x", 1_000);
    assert!(answers(&mut juno).is_empty(), "each guest counts alone");

    let first = requests(&mut events).remove(0);
    assert!(desk.registry.answer_request(&first.request_id, None));
    ask(&mina, "c6", "x", 2_000);
    assert_eq!(answers(&mut mina), [yes("c1"), no("c6", RefusedReason::QueueFull)]);
    desk.registry.request_done(&first.request_id, None);
    assert_eq!(letters(&mut mina), [done("c1".into(), first.request_id.clone())], "a second yes: it was sent");
    ask(&mina, "c7", "x", 3_000);
    assert!(answers(&mut mina).is_empty() && requests(&mut events).len() == 1, "there is room again");

    ask(&juno, "bad", "a\u{1b}[201~b", 5_000);
    ask(&juno, "long", &"x".repeat(MAX_REQUEST_CHARS + 1), 5_000);
    assert_eq!(answers(&mut juno), [no("bad", RefusedReason::Invalid), no("long", RefusedReason::TooLong)]);
}

#[test]
fn a_window_that_starts_again_frees_what_was_taken_in_every_share_and_nothing_else() {
    let desk = desk();
    let (other, token) = desk.registry.create_common(new_share("t2", ""), None).unwrap();
    let caller = Caller { token: token.expose(), guest: Some(&key(1)), name: Some("Juno") };
    let mut juno = desk.registry.admit(&other, caller, Way::Local).unwrap();
    let mut mina = desk.invited("Mina");
    let mut events = desk.registry.subscribe();
    for share_id in [&desk.share_id, &other] {
        desk.registry.allow_requests(share_id, true).unwrap();
    }
    let start = Instant::now();
    let ask = |guest: &Guest, id: &str, ms| {
        desk.registry.request_at(guest.connection, id, "x", start + Duration::from_millis(ms));
    };
    for id in ["c1", "c2", "c3"] {
        ask(&mina, id, 0);
    }
    ask(&juno, "j1", 0);
    let asked = requests(&mut events);
    for taken in [&asked[0], &asked[1], &asked[3]] {
        assert!(desk.registry.answer_request(&taken.request_id, None));
    }
    let waiting = || {
        let of = |s: super::super::registry::ShareView| s.participants.iter().map(|p| p.waiting).sum::<usize>();
        desk.registry.states().into_iter().map(of).sum::<usize>()
    };
    assert_eq!(waiting(), 3);

    while events.try_recv().is_ok() {}
    desk.registry.free_taken_requests();
    assert_eq!(waiting(), 0);
    let told: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
    assert!(matches!(told[..], [ShareEvent::Changed]), "{told:?}");
    desk.registry.free_taken_requests();
    assert!(events.try_recv().is_err(), "there was nothing left to free");

    // The one that the window has still to answer keeps its place, and there is room beside it.
    assert!(desk.registry.answer_request(&asked[2].request_id, None));
    for (id, ms) in [("c4", 5_000), ("c5", 5_000), ("c6", 5_000)] {
        ask(&mina, id, ms);
    }
    let freed = |id| no(id, RefusedReason::Cancelled);
    let told = [yes("c1"), yes("c2"), freed("c1"), freed("c2"), yes("c3"), no("c6", RefusedReason::QueueFull)];
    assert_eq!(answers(&mut mina), told);
    assert_eq!(answers(&mut juno), [yes("j1"), freed("j1")]);
}

#[test]
fn the_switch_a_pause_and_a_kick_take_back_what_waits() {
    let desk = desk();
    let mut events = desk.registry.subscribe();
    let (mut mina, juno) = (desk.invited("Mina"), desk.join(1, "Juno"));
    let on = || desk.registry.allow_requests(&desk.share_id, true).unwrap();
    on();
    desk.registry.request(mina.connection, "c1", "one");
    desk.registry.request(mina.connection, "c2", "two");
    let asked = requests(&mut events);
    assert!(desk.registry.answer_request(&asked[0].request_id, None));
    desk.registry.allow_requests(&desk.share_id, false).unwrap();
    let over = [yes("c1"), no("c1", RefusedReason::Cancelled), no("c2", RefusedReason::NotAllowed)];
    assert_eq!(answers(&mut mina), over);
    assert!(!desk.registry.answer_request(&asked[1].request_id, None));
    assert_eq!((desk.waiting(&mina), mina.perm.borrow().request), (0, false));

    on();
    desk.registry.request(juno.connection, "c1", "three");
    let asked = requests(&mut events).remove(0);
    assert_eq!(desk.registry.kick(&desk.share_id, &juno.who.participant_id), Ok(Kicked::Common));
    assert!(!desk.registry.answer_request(&asked.request_id, None));

    desk.registry.request(mina.connection, "c3", "four");
    let asked = requests(&mut events).remove(0);
    let shut = || desk.registry.shut(&desk.share_id, &asked.request_id);
    assert_eq!(shut(), Some(GateReason::Withdrawn), "the app has not taken it");
    desk.registry.pause(&desk.share_id);
    assert!(!desk.registry.answer_request(&asked.request_id, None));
    assert_eq!(shut(), Some(GateReason::Paused));
    assert_eq!(desk.registry.allow_requests(&desk.share_id, true), Err(TalkError::Paused));
    answers(&mut mina);
    desk.registry.request(mina.connection, "c4", "five");
    desk.registry.chat(mina.connection, "c5", ChatRoom::All, "six");
    assert!(letters(&mut mina).is_empty() && requests(&mut events).is_empty(), "nobody listens to who is being cut");
    desk.registry.resume(&desk.share_id);
    assert_eq!(shut(), Some(GateReason::NotAllowed), "off after a resume");
    assert_eq!(desk.registry.allow_requests("no-such-share", true), Err(TalkError::NoShare));

    on();
    assert!(desk.registry.update(&desk.share_id, "api", "codex", Reach::Local));
    assert!(!desk.view().allow_requests, "not for another program");
}

#[test]
fn typing_marks_end_and_are_not_shown_to_their_owner() {
    let desk = desk();
    let mut events = desk.registry.subscribe();
    let (mina, juno) = (desk.invited("Mina"), desk.join(1, "Juno"));
    let told = |events: &mut tokio::sync::broadcast::Receiver<ShareEvent>| -> Vec<Vec<String>> {
        let ids = |event| if let ShareEvent::Typing { ids, .. } = event { Some(ids) } else { None };
        std::iter::from_fn(|| events.try_recv().ok()).filter_map(ids).collect()
    };
    let start = Instant::now();
    let types = |guest: &Guest, on, ms| {
        desk.registry.typing_at(guest.connection, on, start + Duration::from_millis(ms));
    };
    types(&mina, true, 0);
    assert!(told(&mut events).is_empty(), "requests are off");

    desk.registry.allow_requests(&desk.share_id, true).unwrap();
    let id = mina.who.participant_id.clone();
    types(&mina, true, 0);
    types(&mina, true, 0);
    // Dropped, or the mark would last until 7,100.
    types(&mina, true, 100);
    assert_eq!(told(&mut events), [vec![id.clone()]], "only when it changes");
    assert_eq!((juno.typing.borrow().clone(), mina.typing.borrow().len()), (vec![id.clone()], 0));
    assert_eq!(desk.registry.tidy(start + Duration::from_millis(5_999)), Some(start + Duration::from_secs(6)));
    desk.registry.tidy(start + Duration::from_secs(6));
    assert_eq!((told(&mut events), juno.typing.borrow().len()), (vec![vec![]], 0));

    types(&mina, true, 10_000);
    types(&mina, false, 10_000);
    assert_eq!(told(&mut events), [vec![id.clone()], vec![]]);
    types(&mina, true, 20_000);
    drop(mina);
    assert_eq!(told(&mut events), [vec![id], vec![]], "gone with the guest");
    types(&juno, true, 20_000);
    desk.registry.end(&desk.share_id);
    assert_eq!(told(&mut events).last(), Some(&vec![]), "and with the share");
}

#[test]
fn a_private_talk_never_reaches_another_guest() {
    let desk = desk();
    let (mut mina, mut juno) = (desk.invited("Mina"), desk.join(1, "Juno"));
    let mut sora = desk.join(2, "Sora");
    let say = |guest: &Guest, room, text| desk.registry.chat(guest.connection, "c1", room, text);
    say(&mina, ChatRoom::All, "for all");
    say(&juno, ChatRoom::Host, "for the host");
    let id = juno.who.participant_id.clone();
    let answer = desk.registry.host_chat(&desk.share_id, Some(&id), "for juno").unwrap();
    assert_eq!((answer.room, answer.peer.as_deref()), (HostRoom::Direct, Some(id.as_str())));
    assert_eq!((answer.from.id.as_str(), answer.from.name.as_str(), answer.from.host), ("host", "Host", Some(true)));
    desk.registry.host_chat(&desk.share_id, None, "from the host").unwrap();

    for guest in [&mut mina, &mut sora] {
        assert_eq!(texts(guest), ["for all", "from the host"]);
    }
    let all = ["for all", "for the host", "for juno", "from the host"];
    assert_eq!(texts(&mut juno), all);
    let of = |guest: &Guest| guest.chats.iter().map(|c| c.text.clone()).collect::<Vec<_>>();
    assert_eq!(of(&desk.join(1, "Juno")), all);
    assert_eq!(of(&desk.join(2, "Sora")), ["for all", "from the host"]);
    assert_eq!(of(&desk.join(3, "New")), ["for all", "from the host"]);
    let listed = desk.registry.chats(&desk.share_id).unwrap();
    assert_eq!(listed.iter().map(|c| c.text.as_str()).collect::<Vec<_>>(), all);
    assert_eq!(listed[1].from.common, Some(true));
    assert!(!format!("{listed:?}").contains("for"));

    // Kept through a pause, gone with the share.
    desk.registry.pause(&desk.share_id);
    assert_eq!(desk.registry.chats(&desk.share_id).unwrap().len(), 4);
    assert_eq!(desk.registry.host_chat(&desk.share_id, None, "x"), Err(TalkError::Paused));
    desk.registry.resume(&desk.share_id);
    assert_eq!(of(&desk.join(2, "Sora")).len(), 2);
    desk.registry.end(&desk.share_id);
    assert_eq!(desk.registry.chats(&desk.share_id), Err(TalkError::NoShare));
}

#[test]
fn a_block_is_for_both_entries_of_the_same_browser() {
    let desk = desk();
    let mut events = desk.registry.subscribe();
    let invite = desk.registry.create(new_share("t1", "Mina")).unwrap();
    let caller = Caller { token: invite.token.expose(), guest: Some(&key(5)), name: None };
    let invited = desk.registry.admit(&desk.share_id, caller, Way::Local).unwrap();
    let (common, other) = (desk.join(5, "Somebody"), desk.join(6, "Sora"));
    // Nobody knows the browsers of these two, so they are not the same one.
    let (nari, jun) = (desk.invited("Nari"), desk.invited("Jun"));
    desk.registry.allow_requests(&desk.share_id, true).unwrap();
    let may = |guest: &Guest| (guest.perm.borrow().chat, guest.perm.borrow().request);
    let mute = |guest: &Guest, on| desk.registry.mute(&desk.share_id, &guest.who.participant_id, on).unwrap();
    for (blocked, unblocked) in [(&invited, &common), (&common, &invited)] {
        for guest in [&invited, &common, &other] {
            desk.registry.request(guest.connection, "r1", "x");
        }
        assert!(requests(&mut events).iter().all(|r| desk.registry.answer_request(&r.request_id, None)));
        assert_eq!([&invited, &common, &other].map(|guest| desk.waiting(guest)), [1, 1, 1]);
        mute(blocked, true);
        assert_eq!([&invited, &common].map(may), [(false, false); 2]);
        assert_eq!([&other, &nari, &jun].map(may), [(true, true); 3]);
        assert_eq!([&invited, &common, &other].map(|guest| desk.waiting(guest)), [0, 0, 1]);
        let blocks = desk.view().participants.iter().filter(|p| p.chat_muted).count();
        assert_eq!(blocks, 2, "the host sees both");
        mute(unblocked, false);
        assert_eq!([&invited, &common].map(may), [(true, true); 2]);
        mute(&other, true);
        assert_eq!([&invited, &common, &other].map(may), [(true, true), (true, true), (false, false)]);
        mute(&other, false);
    }
    mute(&nari, true);
    assert_eq!([&nari, &jun].map(may), [(false, false), (true, true)]);
}

#[test]
fn chat_can_be_switched_off_and_a_guest_muted() {
    let desk = desk();
    let (mut mina, mut juno) = (desk.invited("Mina"), desk.join(1, "Juno"));
    let start = Instant::now();
    let say = |guest: &Guest, id: &str, text: &str, s| {
        desk.registry.chat_at(guest.connection, id, ChatRoom::All, text, start + Duration::from_secs(s));
    };
    desk.registry.mute(&desk.share_id, &juno.who.participant_id, true).unwrap();
    say(&juno, "c1", "x", 0);
    say(&mina, "c1", "y", 0);
    assert_eq!(letters(&mut juno).first(), Some(&refusal("c1".into(), RefusedReason::NotAllowed)));
    assert_eq!((juno.perm.borrow().chat, mina.perm.borrow().chat), (false, true));
    assert!(desk.view().participants.iter().any(|p| p.chat_muted));
    // It lasts when the guest comes back, and is for requests too.
    drop(juno);
    let mut juno = desk.join(1, "Juno");
    assert!(!juno.perm.borrow().chat);
    desk.registry.allow_requests(&desk.share_id, true).unwrap();
    assert!(!juno.perm.borrow().request && mina.perm.borrow().request);
    desk.registry.request_at(juno.connection, "r1", "x", start);
    assert_eq!(answers(&mut juno), [no("r1", RefusedReason::NotAllowed)]);
    desk.registry.mute(&desk.share_id, &juno.who.participant_id, false).unwrap();
    assert!(juno.perm.borrow().request);
    // Blocking takes back what waits, of this guest alone.
    let mut events = desk.registry.subscribe();
    for (guest, id) in [(&juno, "r2"), (&juno, "r3"), (&mina, "r2")] {
        desk.registry.request_at(guest.connection, id, "x", start);
    }
    let asked: Vec<_> = requests(&mut events).into_iter().map(|r| r.request_id).collect();
    assert!(desk.registry.answer_request(&asked[0], None) && desk.registry.answer_request(&asked[2], None));
    desk.registry.mute(&desk.share_id, &juno.who.participant_id, true).unwrap();
    assert_eq!(answers(&mut juno), [yes("r2"), no("r2", RefusedReason::Cancelled), no("r3", RefusedReason::NotAllowed)]);
    let shut = |id: &String| desk.registry.shut(&desk.share_id, id);
    assert_eq!((shut(&asked[0]), shut(&asked[2])), (Some(GateReason::Withdrawn), None));
    assert!(!desk.registry.answer_request(&asked[1], None));
    desk.registry.mute(&desk.share_id, &juno.who.participant_id, false).unwrap();
    assert_eq!(shut(&asked[0]), Some(GateReason::Withdrawn));

    // Nor does a new key help who came with the common token, or who has it besides an invite.
    let open = || desk.view().common.unwrap().open;
    let again = |key: Option<&str>| desk.join_as(key, Some("Juno")).is_err();
    assert!(!open() && again(Some(&key(2))) && again(None));
    desk.registry.set_common_open(&desk.share_id, true);
    let sora = desk.invited("Sora");
    desk.registry.mute(&desk.share_id, &sora.who.participant_id, true).unwrap();
    assert!(!open() && again(Some(&key(2))) && again(None));
    for guest in [&sora, &juno] {
        desk.registry.mute(&desk.share_id, &guest.who.participant_id, false).unwrap();
    }
    assert!(!open(), "only the host opens it");
    desk.registry.set_common_open(&desk.share_id, true);

    // One agent has twenty requests to work off, whoever they are from.
    desk.registry.allow_requests(&desk.share_id, true).unwrap();
    // The last places are for those with an invite. Mina has one already.
    let ask = |guest: &Guest, id: &str| desk.registry.request_at(guest.connection, id, "x", start);
    let others: Vec<_> = (2..7).map(|n| desk.join(n, "Guest")).collect();
    let mut full = desk.join(9, "Guest");
    others.iter().flat_map(|guest| [guest; 3]).take(13).for_each(|guest| ask(guest, "r1"));
    ask(&full, "r1");
    assert_eq!(answers(&mut full), [no("r1", RefusedReason::QueueFull)]);
    let mut nari = desk.invited("Nari");
    [&mina, &mina, &sora, &sora, &sora, &nari].map(|guest| ask(guest, "r5"));
    assert!(answers(&mut nari).is_empty());
    ask(&nari, "r6");
    assert_eq!(answers(&mut nari), [no("r6", RefusedReason::QueueFull)]);
    desk.registry.request_done(&asked[2], None);
    ask(&full, "r2");
    ask(&nari, "r7");
    assert_eq!(answers(&mut full), [no("r2", RefusedReason::QueueFull)]);
    assert!(answers(&mut nari).is_empty());
    assert_eq!(desk.registry.mute(&desk.share_id, "nobody", true), Err(TalkError::NoParticipant));

    desk.registry.allow_chat(&desk.share_id, false).unwrap();
    assert!(!desk.view().allow_chat);
    say(&juno, "c2", "x", 0);
    assert_eq!(answers(&mut juno), [no("c2", RefusedReason::NotAllowed)]);
    assert_eq!(desk.registry.host_chat(&desk.share_id, None, "x"), Err(TalkError::ChatOff));
    desk.registry.allow_chat(&desk.share_id, true).unwrap();

    answers(&mut mina);
    for i in 0..6 {
        say(&mina, &format!("d{i}"), "x", 10);
    }
    assert_eq!(answers(&mut mina).pop(), Some(no("d5", RefusedReason::Rate)));
    say(&mina, "e", "\u{1b}", 20);
    say(&mina, "f", &"x".repeat(MAX_CHAT_CHARS + 1), 20);
    assert_eq!(answers(&mut mina), [no("e", RefusedReason::Invalid), no("f", RefusedReason::TooLong)]);
    let long = "x".repeat(MAX_CHAT_CHARS + 1);
    for (text, fault) in [("\0", TextFault::Invalid), (long.as_str(), TextFault::TooLong)] {
        assert_eq!(desk.registry.host_chat(&desk.share_id, None, text), Err(TalkError::Text(fault)));
    }
    assert_eq!(desk.registry.host_chat(&desk.share_id, Some("nobody"), "x"), Err(TalkError::NoParticipant));
}

#[test]
fn an_emoji_stays_whole_in_the_chat_and_in_nothing_else() {
    let desk = desk();
    let mut mina = desk.invited("Mina");
    let family = "👨\u{200d}👩\u{200d}👧 a\u{200d}b ❤\u{fe0f}\u{202e}";
    desk.registry.chat(mina.connection, "c1", ChatRoom::All, family);
    assert_eq!(texts(&mut mina), ["👨\u{200d}👩\u{200d}👧 ab ❤\u{fe0f}"]);
    let own = desk.registry.host_chat(&desk.share_id, None, family).unwrap();
    assert_eq!(own.text, "👨\u{200d}👩\u{200d}👧 ab ❤\u{fe0f}");

    let mut events = desk.registry.subscribe();
    desk.registry.allow_requests(&desk.share_id, true).unwrap();
    desk.registry.request(mina.connection, "r1", family);
    assert_eq!(requests(&mut events).remove(0).text, "👨👩👧 ab ❤", "typed into the terminal");
}

#[test]
fn each_room_keeps_its_newest_messages() {
    let desk = desk();
    let mut mina = desk.invited("Mina");
    let id = mina.who.participant_id.clone();
    desk.registry.host_chat(&desk.share_id, Some(&id), "private").unwrap();
    for i in 0..MAX_CHATS + 5 {
        desk.registry.host_chat(&desk.share_id, None, &i.to_string()).unwrap();
        letters(&mut mina);
    }
    let kept = desk.registry.chats(&desk.share_id).unwrap();
    assert_eq!((kept.len(), kept[0].text.as_str(), kept[1].text.as_str()), (MAX_CHATS + 1, "private", "5"));
    // Who does not read is cut, as with the output.
    for _ in 0..=MAX_MAIL {
        desk.registry.host_chat(&desk.share_id, None, "x").unwrap();
    }
    assert_eq!(*mina.killed.borrow(), Some(EndReason::Slow));
}

use crate::share::ReactionChange;

fn author(guest: &Guest) -> ChatAuthor {
    let common = guest.who.common.then_some(true);
    ChatAuthor { id: guest.who.participant_id.clone(), name: guest.who.name.clone(), host: None, common }
}

/// The first message of the share: each emoji with the names of its people.
fn pills(desk: &Desk) -> Vec<(String, Vec<String>)> {
    let first = desk.registry.chats(&desk.share_id).unwrap().remove(0);
    first.reactions.into_iter().map(|r| (r.emoji, r.by.into_iter().map(|p| p.name).collect())).collect()
}

fn pill(emoji: &str, names: &[&str]) -> (String, Vec<String>) {
    (emoji.to_string(), names.iter().map(|name| name.to_string()).collect())
}

#[test]
fn a_reaction_goes_to_exactly_those_who_may_see_the_message() {
    let desk = desk();
    let (mut mina, mut juno) = (desk.invited("Mina"), desk.join(1, "Juno"));
    let mut sora = desk.join(2, "Sora");
    let say = |to: Option<&str>| desk.registry.host_chat(&desk.share_id, to, "hi").unwrap().id;
    let (all, own) = (say(None), say(Some(&juno.who.participant_id)));
    for guest in [&mut mina, &mut juno, &mut sora] {
        letters(guest);
    }
    let mut events = desk.registry.subscribe();
    let mut news = || {
        let change = |event| if let ShareEvent::Reaction { change, .. } = event { Some(change) } else { None };
        std::iter::from_fn(|| events.try_recv().ok()).filter_map(change).collect::<Vec<_>>()
    };
    let react = |guest: &Guest, message: &str, emoji: &str, on| {
        desk.registry.react(guest.connection, "c1", message, emoji, on);
    };
    let change = |message: &str, emoji: &str, on, by| {
        ReactionChange { reference: message.to_string(), emoji: emoji.to_string(), on, by }
    };
    let fine = |message: &str| done("c1".into(), message.to_string());

    // The change first, then the answer to who made it.
    react(&juno, &all, "❤", true);
    let told = change(&all, "❤", true, author(&juno));
    assert_eq!((told.by.name.as_str(), told.by.common), ("Juno", Some(true)));
    assert_eq!(letters(&mut juno), [ServerMsg::Reaction(told.clone()), fine(&all)]);
    for guest in [&mut mina, &mut sora] {
        assert_eq!(letters(guest), [ServerMsg::Reaction(told.clone())]);
    }
    assert_eq!(news(), [told]);

    // It is so already, or never was: fine, and nobody is told.
    react(&juno, &all, "❤\u{fe0f}", true);
    react(&mina, &all, "❤", false);
    assert_eq!((letters(&mut juno), letters(&mut mina)), (vec![fine(&all)], vec![fine(&all)]));
    assert!(letters(&mut sora).is_empty() && news().is_empty());

    // The form that came first is the one everybody gets.
    react(&mina, &all, "❤\u{fe0f}", true);
    let told = change(&all, "❤", true, author(&mina));
    assert_eq!(told.by.common, None);
    assert_eq!(letters(&mut mina), [ServerMsg::Reaction(told.clone()), fine(&all)]);
    assert_eq!((letters(&mut juno), letters(&mut sora)), (vec![ServerMsg::Reaction(told.clone())], vec![ServerMsg::Reaction(told)]));
    news();

    // In a 1:1 nobody else hears of it, and nobody else can.
    react(&juno, &own, "👍", true);
    let told = change(&own, "👍", true, author(&juno));
    assert_eq!(letters(&mut juno), [ServerMsg::Reaction(told.clone()), fine(&own)]);
    assert_eq!(news(), [told]);
    assert!(letters(&mut mina).is_empty() && letters(&mut sora).is_empty());
    for (message, on) in [(own.as_str(), true), (own.as_str(), false), ("no-such-message", true)] {
        react(&mina, message, "👍", on);
        assert_eq!(letters(&mut mina), [refusal("c1".into(), RefusedReason::Gone)], "no hint that it is there");
    }
    assert!(letters(&mut juno).is_empty() && news().is_empty());

    // The host in both rooms.
    let host = |message: &str, emoji: &str, on| desk.registry.host_react(&desk.share_id, message, emoji, on);
    let by = ChatAuthor { id: "host".into(), name: "Host".into(), host: Some(true), common: None };
    host(&own, "😮", true).unwrap();
    assert_eq!(letters(&mut juno), [ServerMsg::Reaction(change(&own, "😮", true, by.clone()))]);
    host(&all, "❤", true).unwrap();
    host(&all, "❤", true).unwrap();
    for guest in [&mut mina, &mut juno, &mut sora] {
        assert_eq!(letters(guest), [ServerMsg::Reaction(change(&all, "❤", true, by.clone()))]);
    }
    assert_eq!(news().len(), 2);
    assert_eq!((host(&all, "x", true), host("gone", "👍", true)), (Err(TalkError::NoEmoji), Err(TalkError::MessageGone)));

    // Who comes later, or again, gets them with the messages.
    let late = desk.join(3, "Late").chats.clone();
    let everybody = vec![author(&juno), author(&mina), by.clone()];
    assert_eq!((late.len(), &late[0].reactions), (1, &vec![Reaction { emoji: "❤".into(), by: everybody }]));
    let again = desk.join(1, "Juno");
    let own_ones: Vec<_> = again.chats[1].reactions.iter().map(|r| r.emoji.as_str()).collect();
    assert_eq!(own_ones, ["👍", "😮"]);
    react(&juno, &all, "👍", true);
    assert!(letters(&mut juno).is_empty() && news().is_empty(), "this connection was replaced");
    react(&again, &all, "❤", false);
    assert_eq!(news(), [change(&all, "❤", false, author(&again))]);
    assert_eq!(pills(&desk), [pill("❤", &["Mina", "Host"])]);
}

#[test]
fn who_may_not_write_may_not_react_or_take_back() {
    let desk = desk();
    let (mut mina, mut juno) = (desk.invited("Mina"), desk.join(1, "Juno"));
    let id = juno.who.participant_id.clone();
    let message = desk.registry.host_chat(&desk.share_id, None, "hi").unwrap().id;
    let private = desk.registry.host_chat(&desk.share_id, Some(&id), "hi").unwrap().id;
    let react = |guest: &Guest, emoji: &str, on| desk.registry.react(guest.connection, "r", &message, emoji, on);
    let host = |message: &str| desk.registry.host_react(&desk.share_id, message, "👍", true);
    react(&juno, "👍", true);
    letters(&mut mina);
    letters(&mut juno);

    desk.registry.mute(&desk.share_id, &id, true).unwrap();
    react(&juno, "👍", false);
    react(&juno, "❤", true);
    assert_eq!(answers(&mut juno), [no("r", RefusedReason::NotAllowed), no("r", RefusedReason::NotAllowed)]);
    assert!(letters(&mut mina).is_empty());
    assert_eq!(pills(&desk), [pill("👍", &["Juno"])], "a block takes nothing away");
    desk.registry.mute(&desk.share_id, &id, false).unwrap();
    react(&juno, "👍", false);
    assert_eq!((answers(&mut juno), pills(&desk).len()), (vec![yes("r")], 0));

    letters(&mut mina);
    desk.registry.allow_chat(&desk.share_id, false).unwrap();
    react(&mina, "👍", true);
    assert_eq!(answers(&mut mina), [no("r", RefusedReason::NotAllowed)]);
    assert_eq!(host(&message), Err(TalkError::ChatOff));
    desk.registry.allow_chat(&desk.share_id, true).unwrap();

    desk.registry.kick(&desk.share_id, &id).unwrap();
    assert_eq!(host(&private), Err(TalkError::NoParticipant));
    host(&message).unwrap();
    letters(&mut mina);

    desk.registry.pause(&desk.share_id);
    react(&mina, "👍", true);
    assert!(letters(&mut mina).is_empty());
    assert_eq!(host(&message), Err(TalkError::Paused));
    assert_eq!(pills(&desk), [pill("👍", &["Host"])], "kept through a pause");
    desk.registry.end(&desk.share_id);
    assert_eq!(host(&message), Err(TalkError::NoShare));
}

#[test]
fn reactions_have_rates_of_their_own() {
    let desk = desk();
    let start = Instant::now();
    let message = desk.registry.host_chat(&desk.share_id, None, "hi").unwrap().id;
    let react = |guest: &Guest, emoji: &str, on, seconds| {
        desk.registry.react_at(guest.connection, "r", &message, emoji, on, start + Duration::from_secs(seconds));
    };
    let mut mina = desk.invited("Mina");
    for n in 0..12 {
        // The rate comes before a look at the emoji. What changes nothing counts too.
        react(&mina, if n < 11 { "👍" } else { "x" }, true, 0);
    }
    let told = answers(&mut mina);
    assert_eq!(told[..10], vec![yes("r"); 10]);
    assert_eq!(told[10..], [no("r", RefusedReason::Rate), no("r", RefusedReason::Rate)]);
    for emoji in ["x", "👍👍", "🇰🇷"] {
        react(&mina, emoji, true, 3);
    }
    react(&mina, "👍", false, 3);
    let told = answers(&mut mina);
    assert_eq!(told[..3], vec![no("r", RefusedReason::Invalid); 3]);
    assert_eq!(told[3..], [no("r", RefusedReason::Rate)]);
    for n in 0..5 {
        desk.registry.chat_at(mina.connection, &format!("c{n}"), ChatRoom::All, "hi", start);
    }
    assert!(answers(&mut mina).iter().all(|(_, reason)| reason.is_none()), "messages have places of their own");

    // All guests together.
    let desk = self::desk();
    let message = desk.registry.host_chat(&desk.share_id, None, "hi").unwrap().id;
    let mut guests: Vec<_> = (0..5).map(|n| desk.join(n, "Guest")).collect();
    let mut react = |n: usize, times: usize, seconds| {
        for _ in 0..times {
            let now = start + Duration::from_secs(seconds);
            desk.registry.react_at(guests[n].connection, "r", &message, "👍", true, now);
        }
        answers(&mut guests[n]).iter().filter(|(_, reason)| reason.is_none()).count()
    };
    assert_eq!([0, 1, 2, 3].map(|n| react(n, 10, 0)), [10; 4]);
    assert_eq!(react(4, 1, 0), 0);
    assert_eq!((react(4, 10, 1), react(0, 1, 1)), (10, 0), "ten more a second");
    desk.registry.host_react(&desk.share_id, &message, "👍", true).unwrap();
    desk.registry.chat_at(guests[0].connection, "c1", ChatRoom::All, "hi", start);
    assert_eq!(answers(&mut guests[0]), [yes("c1")]);
}

#[test]
fn a_guest_is_told_when_there_are_too_many_reactions() {
    const SIX: [&str; 6] = ["👍", "❤", "😂", "😮", "😢", "🙏"];
    let desk = desk();
    let mut mina = desk.invited("Mina");
    let start = Instant::now();
    let messages: Vec<_> = (0..18).map(|_| desk.registry.host_chat(&desk.share_id, None, "hi").unwrap().id).collect();
    letters(&mut mina);
    let mut told = Vec::new();
    for n in 0..102 {
        let now = start + Duration::from_secs(n as u64);
        desk.registry.react_at(mina.connection, "r", &messages[n / 6], SIX[n % 6], true, now);
        told.append(&mut answers(&mut mina));
    }
    assert_eq!(told[..100], vec![yes("r"); 100]);
    assert_eq!(told[100..], [no("r", RefusedReason::QueueFull), no("r", RefusedReason::QueueFull)]);
    let host = |emoji: &str| desk.registry.host_react(&desk.share_id, &messages[0], emoji, true);
    assert!(SIX.iter().all(|emoji| host(emoji).is_ok()));
    assert_eq!(host("🎉"), Err(TalkError::ReactionsFull));
}

#[test]
fn reactions_stay_when_somebody_leaves_and_are_still_his_when_he_is_back() {
    let desk = desk();
    let (mina, juno) = (desk.invited("Mina"), desk.join(1, "Juno"));
    let message = desk.registry.host_chat(&desk.share_id, None, "hi").unwrap().id;
    let react = |guest: &Guest, emoji: &str, on| desk.registry.react(guest.connection, "r", &message, emoji, on);
    react(&mina, "👍", true);
    react(&juno, "👍", true);
    react(&juno, "❤", true);
    let before = [pill("👍", &["Mina", "Juno"]), pill("❤", &["Juno"])];
    let id = juno.who.participant_id.clone();
    drop(juno);
    assert_eq!(pills(&desk), before);
    // His name goes to the host. What he reacted keeps the one of then.
    desk.registry.set_host_name("Juno");
    let mut juno = desk.join(1, "Juno");
    assert_eq!((&juno.who.participant_id, juno.who.name.as_str()), (&id, "Juno (2)"));
    assert_eq!(pills(&desk), before);
    react(&juno, "❤", false);
    assert_eq!(answers(&mut juno), [yes("r")]);
    react(&juno, "😮", true);
    let after = [pill("👍", &["Mina", "Juno"]), pill("😮", &["Juno (2)"])];
    assert_eq!(pills(&desk), after);

    // Another browser is somebody else, whatever name he takes.
    let other = desk.join(2, "Juno (2)");
    react(&other, "😮", false);
    assert_eq!(pills(&desk), after);

    desk.registry.kick(&desk.share_id, &id).unwrap();
    assert!(desk.registry.revoke(&desk.share_id, &mina.who.participant_id));
    assert_eq!(pills(&desk), after, "like what he said");
}

#[test]
fn the_same_key_is_the_same_person() {
    let desk = desk();
    let mut events = desk.registry.subscribe();
    let first = desk.join(1, "Juno");
    assert!(first.who.common && first.who.participant_id.len() <= 32);
    let second = desk.join(1, "Somebody else");
    assert_eq!(second.who, first.who);
    assert_eq!(*first.killed.borrow(), Some(EndReason::Replaced));
    assert_eq!((desk.view().common.unwrap().connected, desk.view().participants.len()), (1, 1));
    assert_eq!(second.people.borrow().len(), 1);
    let id = first.who.participant_id.clone();
    drop(first);
    assert!(desk.view().participants[0].connected);
    drop(second);
    let news: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
    let count = |wanted: fn(&ShareEvent) -> bool| news.iter().filter(|e| wanted(e)).count();
    let told = [
        count(|e| matches!(e, ShareEvent::Connected(_))),
        count(|e| matches!(e, ShareEvent::Replaced(_))),
        count(|e| matches!(e, ShareEvent::Disconnected(..))),
    ];
    assert_eq!(told, [1, 1, 1], "{news:?}");
    assert!(!desk.view().participants[0].connected);
    // A known key needs no name.
    let back = desk.join_as(Some(&key(1)), None).unwrap();
    assert_eq!((&back.who.participant_id, back.who.name.as_str()), (&id, "Juno"));
    // Another share cannot tell that it is the same person.
    assert_ne!(self::desk().join(1, "Juno").who.participant_id, id);

    // The same page with an invite of its own is that invite's guest, and the key opens only the
    // person of the common token.
    let mina = desk.registry.create(new_share("t1", "Mina")).unwrap();
    let caller = Caller { token: mina.token.expose(), guest: Some(&key(1)), name: None };
    let mina = desk.registry.admit(&desk.share_id, caller, Way::Local).unwrap();
    let caller = Caller { guest: Some(&key(2)), ..caller };
    drop(desk.registry.admit(&desk.share_id, caller, Way::Local).unwrap());
    assert_eq!((mina.who.name.as_str(), back.killed.borrow().is_none()), ("Mina", true));
    assert_eq!(desk.join(1, "").who.participant_id, id);
    let sora = desk.join(2, "Sora").who.clone();
    assert!(sora.common && sora.participant_id != mina.who.participant_id);

    for name in [None, Some(""), Some("\u{200b}")] {
        assert_eq!(desk.join_as(Some(&key(3)), name).err(), Some(Refused::Name), "{name:?}");
    }
    assert_eq!(desk.join_as(Some("short"), Some("Sora")).err(), Some(Refused::Token));
    let (a, b) = (desk.join_as(None, Some("Sora")).unwrap(), desk.join_as(None, Some("Sora")).unwrap());
    assert_ne!(a.who.participant_id, b.who.participant_id, "without a key it is somebody new");
}

#[test]
fn no_guest_gets_the_name_of_somebody_else() {
    let desk = desk();
    let mina = desk.invited("Mina");
    assert_eq!((mina.who.name.as_str(), mina.who.common), ("Mina", false));
    let names: Vec<_> = ["mina", "MINA", "Juno", "juno\u{200b}"]
        .iter()
        .enumerate()
        .map(|(n, name)| desk.join(n + 1, name).who.name.clone())
        .collect();
    assert_eq!(names, ["mina (2)", "MINA (3)", "Juno", "juno (2)"]);
    let long = "x".repeat(60);
    desk.join(6, &long);
    let other = desk.join(7, &long).who.name.clone();
    assert!(other.ends_with("x (2)") && other.chars().count() == 60, "{other}");

    // They make way for an invite, and for a new name of the host.
    let juno = desk.join(3, "");
    desk.registry.create(new_share("t1", "JUNO")).unwrap();
    assert_eq!(juno.people.borrow().last().unwrap().name, "Juno (3)");
    desk.registry.set_host_name("juno (3)");
    assert_eq!(juno.people.borrow().last().unwrap().name, "Juno (3) (2)");
}

#[test]
fn another_spelling_of_the_hosts_name_is_still_the_hosts_name() {
    for (host, guest) in [
        ("Ren\u{e9}", "Rene\u{301}"),
        ("Ren\u{e9}", "Ｒｅｎ\u{e9}"),
        ("희성", "\u{1112}\u{1174}\u{1109}\u{1165}\u{11bc}"),
        ("Kim", "k\u{2800}IM"),
        // Reserved, whatever the host is called.
        ("Kim", "Ｈｏｓｔ"),
    ] {
        let desk = desk();
        desk.registry.set_host_name(host);
        assert_eq!(desk.join_as(Some(&key(1)), Some(guest)).err(), Some(Refused::Name), "{guest}");
        assert!(desk.view().participants.is_empty());
    }
}

/// Everybody waits while a name is looked for.
#[test]
fn a_name_that_many_have_is_found_a_number_quickly() {
    // Eighteen times as long in its key.
    let name = "\u{fdfa}".repeat(MAX_NAME_CHARS);
    let (mut room, started) = (Room::default(), Instant::now());
    for n in 0..200 {
        room.newcomer(format!("p{n}"), &name, None, &[]).gone = Some(started);
    }
    let spent = started.elapsed();
    eprintln!("200 newcomers with one long name: {spent:?}");
    assert!(spent < Duration::from_secs(1), "{spent:?}");
    let keys: HashSet<_> = room.people.iter().map(|p| name_key(&p.name)).collect();
    assert_eq!((room.people.len(), keys.len()), (MAX_COMMON_PEOPLE, MAX_COMMON_PEOPLE));
}

#[test]
fn only_so_many_new_people_come_and_talk_at_once() {
    let desk = desk();
    desk.registry.set_common_max(&desk.share_id, 50);
    let start = Instant::now();
    let come = |n: usize, seconds| {
        let caller = Caller { token: &desk.token, guest: Some(&key(n)), name: Some("Guest") };
        desk.registry.admit_at(&desk.share_id, caller, Way::Local, start + Duration::from_secs(seconds))
    };
    let guests: Vec<_> = (0..10).map(|n| come(n, 0).unwrap()).collect();
    assert_eq!(come(10, 0).err(), Some(Refused::TooOften));
    assert_eq!(desk.view().participants.len(), 10, "nobody is remembered who did not get in");
    assert!(come(9, 0).is_ok(), "who is known does not count");
    desk.invited("Mina");
    assert!(come(10, 7).is_ok());
    assert_eq!(come(11, 7).err(), Some(Refused::TooOften), "one every six seconds");

    let kept = || desk.registry.chats(&desk.share_id).unwrap().len();
    for (seconds, expected) in [(0, 20), (1, 30)] {
        for guest in guests[..9].iter().flat_map(|guest| [guest; 3]) {
            let now = start + Duration::from_secs(seconds);
            desk.registry.chat_at(guest.connection, "c1", ChatRoom::All, "x", now);
        }
        assert_eq!(kept(), expected);
    }
    desk.registry.host_chat(&desk.share_id, None, "the host is not held back").unwrap();
    assert_eq!(kept(), 31);
}

#[test]
fn the_common_token_has_its_limits() {
    let desk = desk();
    assert!(desk.registry.set_common_max(&desk.share_id, 2));
    let (one, _two) = (desk.join(1, "A"), desk.join(2, "B"));
    assert_eq!(desk.join_as(Some(&key(3)), Some("C")).err(), Some(Refused::Full));
    let again = desk.join_as(Some(&key(1)), None).unwrap();
    assert_eq!(*one.killed.borrow(), Some(EndReason::Replaced), "it counts people");
    let _mina = desk.invited("Mina");
    drop(one);
    assert_eq!(desk.join_as(Some(&key(3)), Some("C")).err(), Some(Refused::Full));
    drop(again);
    let _three = desk.join(3, "C");
    desk.registry.set_common_max(&desk.share_id, 50);
    let four = desk.join(4, "D");
    desk.registry.set_common_max(&desk.share_id, 2);
    assert_eq!(*four.killed.borrow(), None, "nobody is dropped");
    assert_eq!(desk.view().common.map(|c| (c.max, c.connected)), Some((2, 3)));

    // Per key: one who connects again and again does not keep the others out.
    desk.registry.set_common_max(&desk.share_id, 50);
    for _ in 0..MAX_CONNECTS {
        desk.join(5, "E");
    }
    assert_eq!(desk.join_as(Some(&key(5)), None).err(), Some(Refused::TooOften));
    desk.join(6, "F");
}

#[test]
fn a_kicked_key_stays_out_until_the_share_ends() {
    let desk = desk();
    let (juno, sora) = (desk.join(1, "Juno"), desk.join(2, "Sora"));
    let id = juno.who.participant_id.clone();
    assert_eq!(desk.registry.kick(&desk.share_id, "nobody"), Err(TalkError::NoParticipant));
    assert_eq!(desk.registry.kick(&desk.share_id, &id), Ok(Kicked::Common));
    assert_eq!(*juno.killed.borrow(), Some(EndReason::Revoked));
    assert!(desk.view().participants.iter().all(|p| p.id != id));
    assert_eq!(sora.people.borrow().len(), 1);
    assert_eq!(desk.join_as(Some(&key(1)), Some("Juno")).err(), Some(Refused::Token));

    // Not with a new token either, and not after a restart of the app.
    let (_, token) = desk.registry.create_common(new_share("t1", ""), None).unwrap();
    let saved = serde_json::to_string(&desk.registry.stored()).unwrap();
    for secret in [token.expose(), &desk.token, &key(1), &key(2)] {
        assert!(!saved.contains(secret) && !format!("{:?}", desk.registry.stored()).contains(&hash(secret)));
    }
    assert!(!saved.contains("Sora"));
    let later = Registry::new();
    later.load(serde_json::from_str(&saved).unwrap());
    later.resume(&desk.share_id);
    let join = |n| {
        let key = key(n);
        later.admit(&desk.share_id, Caller { token: token.expose(), guest: Some(&key), name: Some("Juno") }, Way::Local)
    };
    assert_eq!(join(1).err(), Some(Refused::Token));
    assert!(join(2).is_ok() && later.common_token(&desk.share_id).is_none());

    let mina = desk.invited("Mina");
    assert_eq!(desk.registry.kick(&desk.share_id, &mina.who.participant_id), Ok(Kicked::Personal));
    assert_eq!(*mina.killed.borrow(), None, "that is for a revoke");
}

#[test]
fn a_new_common_token_ends_the_old_one_and_the_last_way_in_ends_the_share() {
    let desk = desk();
    let raw = desk.token.strip_prefix("bbg_").unwrap();
    assert_eq!(raw.len(), 32);
    desk.registry.set_common_max(&desk.share_id, 7);
    let (juno, mina) = (desk.join(1, "Juno"), desk.invited("Mina"));
    let (share_id, token) = desk.registry.create_common(new_share("t1", ""), None).unwrap();
    assert_eq!((share_id, desk.view().common.unwrap().max), (desk.share_id.clone(), 7));
    assert_eq!((*juno.killed.borrow(), *mina.killed.borrow()), (Some(EndReason::Revoked), None));
    assert_eq!(desk.join_as(Some(&key(1)), None).err(), Some(Refused::Token));
    assert_eq!(desk.registry.common_token(&desk.share_id).unwrap().expose(), token.expose());

    // The last personal invite goes, and the share stays for the common one.
    assert!(desk.registry.revoke(&desk.share_id, &mina.who.participant_id));
    assert_eq!(desk.registry.states().len(), 1);
    // She may have the common token, and never said with which key she would use it.
    assert!(!desk.view().common.unwrap().open);
    desk.registry.set_common_open(&desk.share_id, true);
    let caller = Caller { token: token.expose(), guest: None, name: Some("Juno") };
    let last = desk.registry.admit(&desk.share_id, caller, Way::Local).unwrap();
    assert!(desk.registry.end_common(&desk.share_id) && !desk.registry.end_common(&desk.share_id));
    assert_eq!(*last.killed.borrow(), Some(EndReason::Revoked));
    assert!(desk.registry.states().is_empty() && !desk.registry.set_common_max(&desk.share_id, 5));

    // With somebody else invited it stays.
    let desk = self::desk();
    let mina = desk.invited("Mina");
    assert!(desk.registry.end_common(&desk.share_id));
    assert!(desk.view().common.is_none() && mina.killed.borrow().is_none());
}

#[test]
fn people_who_come_and_go_do_not_pile_up() {
    let desk = desk();
    let muted = desk.join(9_000, "Muted").who.participant_id.clone();
    desk.registry.mute(&desk.share_id, &muted, true).unwrap();
    desk.registry.set_common_open(&desk.share_id, true);
    desk.registry.allow_requests(&desk.share_id, true).unwrap();
    // Gone too, but what he asked for is still to be typed.
    let waits = {
        let guest = desk.join(9_002, "Waits");
        desk.registry.request(guest.connection, "c1", "x");
        guest.who.participant_id.clone()
    };
    let stays = desk.join(9_001, "Stays");
    for n in 0..MAX_COMMON_PEOPLE + 20 {
        let caller = Caller { token: &desk.token, guest: Some(&key(n)), name: Some("Guest") };
        let later = Instant::now() + Duration::from_secs(7 * n as u64);
        desk.registry.admit_at(&desk.share_id, caller, Way::Local, later).unwrap();
    }
    let people = desk.view().participants;
    assert_eq!(people.len(), MAX_COMMON_PEOPLE);
    for id in [&muted, &waits, &stays.who.participant_id] {
        assert!(people.iter().any(|p| p.id == *id));
    }
}
