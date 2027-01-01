//! A page script as the expression the browser is asked to evaluate.

/// The JSON of the (awaited) value of `expression`. A script file ends with `;`, which
/// inside the parentheses is a syntax error: it never ran, so forgetting a site kept the
/// data of its open page (FORGET-02), and a recording never stopped.
pub(crate) fn awaited_json(expression: &str) -> String {
    let expression = expression.trim_end().trim_end_matches(';');
    format!("(async()=>JSON.stringify(await ({expression})))()")
}

#[cfg(test)]
mod tests {
    use super::awaited_json;

    #[test]
    fn a_script_that_ends_with_a_semicolon_is_still_an_expression() {
        assert_eq!(awaited_json("(f)();\n"), "(async()=>JSON.stringify(await ((f)())))()");
        assert_eq!(awaited_json("document.title"), "(async()=>JSON.stringify(await (document.title)))()");
        for script in [include_str!("../page-js/clear-storage.js"), include_str!("../page-js/record-stop.js")] {
            assert!(!awaited_json(script).contains(";)))()"), "{script}");
        }
    }
}
