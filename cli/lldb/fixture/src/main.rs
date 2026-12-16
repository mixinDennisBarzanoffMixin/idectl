// What the catch viewer must print as readable values. Run by ../test.py, which stops on the line marked STOP.
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;

#[derive(Clone, Copy, Debug)]
enum Kind { User, Machine }
struct Principal { kind: Kind, id: Arc<str> }
struct Wrapped(String);
enum Shape { Unit, Pair(i32, String), Named { a: u8, b: Option<String> } }

fn main() {
    let owned = String::from("user_owned");
    let slice: &str = "user_slice";
    let boxed: Box<str> = "user_boxed".into();
    let arc: Arc<str> = Arc::from("user_arc");
    let rc: Rc<str> = Rc::from("user_rc");
    let arcstring: Arc<String> = Arc::new("user_arc_string".to_string());
    let borrowed: Cow<str> = Cow::Borrowed("cow_borrowed");
    let cowed: Cow<str> = Cow::Owned("cow_owned".to_string());
    let bytes = bytes::Bytes::from_static(b"user_bytes");
    let binary = bytes::Bytes::from(vec![0u8, 255, 16, 32]);
    let vecu8: Vec<u8> = b"user_vecu8".to_vec();
    let path = std::path::PathBuf::from("/tmp/a/b");
    let uuid = uuid::Uuid::parse_str("67e55044-10b1-426f-9247-bb680e5fe0c8").unwrap();
    let utc = chrono::DateTime::parse_from_rfc3339("2026-12-16T10:20:30Z").unwrap().with_timezone(&chrono::Utc);
    let naive = chrono::NaiveDate::from_ymd_opt(2026, 12, 16).unwrap();
    let odt = time::OffsetDateTime::from_unix_timestamp(1797459275).unwrap();
    let dur = std::time::Duration::from_millis(1500);
    let json: serde_json::Value = serde_json::json!({"name": "x", "n": 3, "list": [1, "two", null], "inner": {"ok": true}});
    let jstr = serde_json::Value::String("json_string".into());
    let map: HashMap<String, i32> = [("a".to_string(), 1), ("b".to_string(), 2)].into();
    let bmap: BTreeMap<String, Option<String>> = [("k".to_string(), Some("v".to_string())), ("z".to_string(), None)].into();
    let set: HashSet<String> = ["s1".to_string()].into();
    let bset: BTreeSet<i32> = [3, 1, 2].into();
    let some: Option<String> = Some("some_text".to_string());
    let none: Option<String> = None;
    let ok: Result<i32, String> = Ok(7);
    let err: Result<i32, String> = Err("failed".to_string());
    let unit = Shape::Unit;
    let pair = Shape::Pair(4, "four".to_string());
    let named = Shape::Named { a: 1, b: Some("b".to_string()) };
    let principal = Principal { kind: Kind::User, id: Arc::from("user_01ABC") };
    let wrapped = Wrapped("user_wrapped".to_string());
    let tuple = (1, "t".to_string());
    let caps: Option<Vec<String>> = Some(vec!["read".to_string(), "write".to_string()]);
    let list: Vec<String> = vec!["one".to_string(), "two".to_string()];
    let ids: Vec<Arc<str>> = vec![Arc::from("id_a"), Arc::from("id_b")];
    let kind = Kind::Machine;
    let mut empty = String::new();
    empty.push('\u{e9}');
    std::hint::black_box((&owned, slice, &boxed, &arc, &rc, &arcstring, &borrowed, &cowed, &bytes, &binary, &vecu8, &path, &uuid, &utc, &naive, &odt, &dur, &json, &jstr, &map, &bmap, &set, &bset, &some, &none, &ok, &err, &unit, &pair, &named, &principal.kind, &principal.id, &wrapped.0, &tuple, &list, &caps, &ids, &kind, &empty)); // STOP main
    stop(&principal, &wrapped);
}

#[inline(never)]
fn stop(principal: &Principal, wrapped: &Wrapped) {
    let role = Some("viewer".to_string());
    std::hint::black_box((principal.id.len(), wrapped.0.len(), &role)); // STOP
}
