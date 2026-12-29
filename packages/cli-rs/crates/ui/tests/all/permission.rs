use indexmap::IndexMap;
use opencode_ui::permission::presentation;
use serde_json::{Value, json};

#[test]
fn read_shows_the_requested_path_and_any_disk_destination() {
    let input = json!({"path": "notes.txt"});
    let metadata = IndexMap::from([("diskPath".into(), json!("/project/.env"))]);
    let format = |path: &str| path.trim_start_matches("/project/").to_owned();
    let read = |extra| presentation("read", &[], extra, &input, &Value::Null, &format);
    assert_eq!(read(None).lines, ["Path: notes.txt"]);
    assert_eq!(read(Some(&metadata)).lines, ["Path: notes.txt", "On disk: .env"]);
}
