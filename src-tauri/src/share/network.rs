//! This computer's addresses in private networks: the only ones, besides loopback, that the share
//! server ever listens on.

use serde::Serialize;
use std::net::{IpAddr, Ipv4Addr};

/// Declared in the order the list has.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NetworkKind {
    /// Tailscale, WireGuard, ZeroTier and the like.
    Vpn,
    Lan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PrivateAddress {
    pub address: Ipv4Addr,
    pub interface: String,
    pub kind: NetworkKind,
}

/// 10/8, 172.16/12, 192.168/16, and 100.64/10, which Tailscale uses, but not Tailscale alone. No
/// loopback, no link-local and nothing public.
pub fn is_private(address: Ipv4Addr) -> bool {
    address.is_private() || is_shared_range(address)
}

/// 100.64.0.0/10 (`Ipv4Addr::is_shared` is not stable).
fn is_shared_range(address: Ipv4Addr) -> bool {
    let [first, second, ..] = address.octets();
    first == 100 && (64..128).contains(&second)
}

/// The interface alone tells. An address of 100.64/10 does not: mobile providers, hotspots and
/// campus networks hand those out too, and nothing encrypts the traffic there.
fn kind(interface: &str) -> NetworkKind {
    // Windows shows names such as "Tailscale".
    let name = interface.to_ascii_lowercase();
    if ["utun", "tun", "wg", "tailscale", "zt"].iter().any(|start| name.starts_with(start)) {
        NetworkKind::Vpn
    } else {
        NetworkKind::Lan
    }
}

/// What this computer has right now, VPNs first. Asks the system, so not on the main thread.
/// Empty when the system does not say: a lookup that fails looks like a computer without private
/// addresses, so one failed lookup pauses the private shares at once (the safe side).
pub fn private_addresses() -> Vec<PrivateAddress> {
    let interfaces = sysinfo::Networks::new_with_refreshed_list();
    let all = interfaces.iter().flat_map(|(name, interface)| {
        interface.ip_networks().iter().map(move |network| (name.clone(), network.addr))
    });
    pick(all)
}

fn pick(all: impl Iterator<Item = (String, IpAddr)>) -> Vec<PrivateAddress> {
    let mut picked: Vec<_> = all
        .filter_map(|(interface, address)| match address {
            IpAddr::V4(address) if is_private(address) => {
                Some(PrivateAddress { address, kind: kind(&interface), interface })
            }
            _ => None,
        })
        .collect();
    picked.sort_by(|a, b| (a.kind, &a.interface, a.address).cmp(&(b.kind, &b.interface, b.address)));
    picked
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_four_private_ranges_count_up_to_their_edges() {
        for inside in [
            "10.0.0.0", "10.255.255.255", "172.16.0.0", "172.31.255.255", "192.168.0.0", "192.168.255.255",
            "100.64.0.0", "100.127.255.255",
        ] {
            assert!(is_private(inside.parse().unwrap()), "{inside}");
        }
        for outside in [
            "0.0.0.0", "127.0.0.1", "169.254.0.1", "169.254.255.255", "255.255.255.255", "224.0.0.1", "8.8.8.8",
            "9.255.255.255", "11.0.0.0", "172.15.255.255", "172.32.0.0", "192.167.255.255", "192.169.0.0",
            "100.63.255.255", "100.128.0.0",
        ] {
            assert!(!is_private(outside.parse().unwrap()), "{outside}");
        }
    }

    #[test]
    fn the_list_has_private_ipv4_only_with_vpns_first() {
        let all = [
            ("lo0", "127.0.0.1"),
            ("en0", "192.168.0.12"),
            ("en0", "fe80::1"),
            ("en1", "169.254.3.4"),
            ("en2", "203.0.113.7"),
            ("en3", "100.64.0.9"),
            ("utun4", "10.8.0.2"),
            ("utun5", "fd7a:115c:a1e0::1"),
            ("Tailscale", "100.101.102.103"),
            ("bridge100", "172.16.4.1"),
        ];
        let list = pick(all.iter().map(|(name, address)| (name.to_string(), address.parse().unwrap())));
        assert_eq!(
            serde_json::to_value(list).unwrap(),
            serde_json::json!([
                { "address": "100.101.102.103", "interface": "Tailscale", "kind": "vpn" },
                { "address": "10.8.0.2", "interface": "utun4", "kind": "vpn" },
                { "address": "172.16.4.1", "interface": "bridge100", "kind": "lan" },
                { "address": "192.168.0.12", "interface": "en0", "kind": "lan" },
                { "address": "100.64.0.9", "interface": "en3", "kind": "lan" },
            ])
        );
    }

    #[test]
    fn the_interface_alone_tells_a_vpn() {
        for name in ["utun0", "tun0", "wg0", "tailscale0", "Tailscale", "ztabcd"] {
            assert_eq!(kind(name), NetworkKind::Vpn, "{name}");
        }
        for name in ["en0", "eth0", "wlan0", "bridge100", "Wi-Fi", "Ethernet"] {
            assert_eq!(kind(name), NetworkKind::Lan, "{name}");
        }
    }

    /// Whatever this computer has, nothing else may ever be offered.
    #[test]
    fn this_computers_list_is_private() {
        for found in private_addresses() {
            assert!(is_private(found.address), "{found:?}");
        }
    }
}
