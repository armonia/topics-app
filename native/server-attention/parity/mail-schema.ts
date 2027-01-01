/** The mail tables of the real schema, born from the Rust migrations. */
import { schemaOf } from "../../chat-schema";

export const MAIL_SQL = `${schemaOf("deliveries", "mail_messages", "mail_inbox_state", "mail_rules", "mail_rule_owed", "mail_rule_actions", "mail_waits").join(";\n")};`;
