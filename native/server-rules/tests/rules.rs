use serde_json::json;
use topics_server_rules::{hooks_config, image_shape};

#[test]
fn a_command_of_u0085_alone_is_a_command_and_one_of_the_byte_order_mark_is_not() {
    let file = json!({ "hooks": [{ "event": "pre-tool", "cmd": "\u{85}" }, { "event": "pre-tool", "cmd": "\u{feff}" }] });
    let (hooks, warnings) = hooks_config::entries(&file, ToString::to_string);
    assert_eq!((hooks.len(), warnings.len()), (1, 1));
}

#[test]
fn the_size_of_an_image_comes_from_its_bytes() {
    let shape = image_shape::image_shape_from_buffer(br#"<svg width="10" height="5"></svg>"#).unwrap();
    assert_eq!((shape.width, shape.height, shape.vector), (10.0, 5.0, true));
}
