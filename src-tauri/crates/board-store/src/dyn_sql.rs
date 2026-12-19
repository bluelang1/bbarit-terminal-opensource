//! `sqlx::query*` for statements built at run time.
//!
//! Since sqlx 0.9 the query functions take `impl SqlSafeStr`: a `&'static str`, or a string the
//! caller wraps in `AssertSqlSafe` to say it was checked. Every statement in this crate is
//! constant text plus the schema prefix (`@@.` → the quoted identifier from `quote_ident`) or
//! other constant fragments; values always go through `$n` binds. These wrappers take that
//! assertion once, with the same signatures as sqlx's functions (turbofish `::<_, T>` still
//! works), so call sites keep passing `&str` / `&String` as they did with sqlx 0.8.
//! Never format a caller-supplied value into a statement that goes through here.

use sqlx::query::{Query, QueryAs, QueryScalar};
use sqlx::{AssertSqlSafe, Database, FromRow};

pub(crate) fn query<'q, DB: Database>(sql: &str) -> Query<'q, DB, DB::Arguments> {
    sqlx::query(AssertSqlSafe(sql.to_owned()))
}

pub(crate) fn query_as<'q, DB, O>(sql: &str) -> QueryAs<'q, DB, O, DB::Arguments>
where
    DB: Database,
    O: for<'r> FromRow<'r, DB::Row>,
{
    sqlx::query_as(AssertSqlSafe(sql.to_owned()))
}

pub(crate) fn query_scalar<'q, DB, O>(sql: &str) -> QueryScalar<'q, DB, O, DB::Arguments>
where
    DB: Database,
    (O,): for<'r> FromRow<'r, DB::Row>,
{
    sqlx::query_scalar(AssertSqlSafe(sql.to_owned()))
}

#[cfg(test)]
pub(crate) fn raw_sql(sql: &str) -> sqlx::RawSql {
    sqlx::raw_sql(AssertSqlSafe(sql.to_owned()))
}
