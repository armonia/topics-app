//! The free channels, in the order the router tries them (`channels.ts`).
//! Pure data plus the one question asked of it: no key, no network.

use std::borrow::Cow;

/// Id of the free-router endpoint in Settings.
pub const FREE_ENDPOINT_ID: &str = "free-router";

/// Names of the keys the free channels read from the server credentials.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CredentialName {
    Gemini,
    Groq,
    Nim,
    Cloudflare,
    CloudflareAccount,
    Zai,
    Inception,
    Amd,
}

impl CredentialName {
    pub const ALL: [CredentialName; 8] = [
        Self::Gemini,
        Self::Groq,
        Self::Nim,
        Self::Cloudflare,
        Self::CloudflareAccount,
        Self::Zai,
        Self::Inception,
        Self::Amd,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Gemini => "gemini",
            Self::Groq => "groq",
            Self::Nim => "nim",
            Self::Cloudflare => "cloudflare",
            Self::CloudflareAccount => "cloudflare-account",
            Self::Zai => "zai",
            Self::Inception => "inception",
            Self::Amd => "amd",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|c| c.as_str() == name)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CapUnit {
    Tokens,
    Requests,
}

/// Known free allowance per day, for the usage report.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FreeCap {
    pub unit: CapUnit,
    pub limit: u32,
}

#[derive(Clone, Debug)]
pub struct FreeChannel {
    pub id: Cow<'static, str>,
    /// Artificial Analysis index at the time of the ranking.
    pub aa: Option<u32>,
    /// Base URL of the OpenAI-compatible API; `{account}` is filled from
    /// `account_key`. `None` only for the broken provider names of `chain_for`.
    pub base: Option<Cow<'static, str>>,
    pub model: Cow<'static, str>,
    /// Credential holding the bearer; `None` = a keyless channel.
    pub key: Option<CredentialName>,
    pub account_key: Option<CredentialName>,
    pub cap: Option<FreeCap>,
    /// A channel that costs money past a daily threshold: the router stops
    /// before it, estimating each request.
    pub daily_neurons: Option<u32>,
    pub note: Option<&'static str>,
}

const GEMINI: &str = "https://generativelanguage.googleapis.com/v1beta/openai";
const GROQ: &str = "https://api.groq.com/openai/v1";
const NIM: &str = "https://integrate.api.nvidia.com/v1";
const KILO: &str = "https://api.kilo.ai/api/gateway";
const TOKEN_FACTORY: &str = "https://developer.amd.com.cn/radeon/api/v1";
const INCEPTION: &str = "https://api.inceptionlabs.ai/v1";
const WORKERS_AI: &str = "https://api.cloudflare.com/client/v4/accounts/{account}/ai/v1";
const ZAI: &str = "https://api.z.ai/api/paas/v4";

fn channel(
    id: &'static str,
    aa: Option<u32>,
    base: &'static str,
    model: &'static str,
    key: Option<CredentialName>,
    note: Option<&'static str>,
) -> FreeChannel {
    FreeChannel {
        id: id.into(),
        aa,
        base: Some(base.into()),
        model: model.into(),
        key,
        account_key: None,
        cap: None,
        daily_neurons: None,
        note,
    }
}

impl FreeChannel {
    fn capped(mut self, unit: CapUnit, limit: u32) -> Self {
        self.cap = Some(FreeCap { unit, limit });
        self
    }
}

pub fn free_channels() -> Vec<FreeChannel> {
    use CapUnit::{Requests, Tokens};
    use CredentialName as C;
    let mut cloudflare = channel(
        "cf-gpt-oss-120b",
        Some(4),
        WORKERS_AI,
        "@cf/openai/gpt-oss-120b",
        Some(C::Cloudflare),
        Some("10K neurons a day free, then paid"),
    );
    cloudflare.account_key = Some(C::CloudflareAccount);
    cloudflare.daily_neurons = Some(9000);
    vec![
        channel(
            "gemini-3.8-flash",
            Some(30),
            GEMINI,
            "gemini-3.8-flash",
            Some(C::Gemini),
            Some("~20 requests a day"),
        )
        .capped(Requests, 20),
        channel(
            "amd-deepseek-v4.1-flash",
            Some(29),
            TOKEN_FACTORY,
            "DeepSeek-V4.1-Flash",
            Some(C::Amd),
            Some("daily cap in points"),
        ),
        channel(
            "amd-glm-5.3-flash",
            Some(28),
            TOKEN_FACTORY,
            "GLM-5.3-Flash",
            Some(C::Amd),
            Some("same cap as above"),
        ),
        channel(
            "groq-qwen3.8-27b",
            Some(18),
            GROQ,
            "qwen/qwen3.8-27b",
            Some(C::Groq),
            Some("1K requests, 200K tokens a day"),
        )
        .capped(Tokens, 200_000),
        channel(
            "nim-nemotron-ultra",
            Some(12),
            NIM,
            "nvidia/nemotron-3-ultra-550b-a55b",
            Some(C::Nim),
            None,
        ),
        channel(
            "kilo-nemotron-ultra",
            Some(12),
            KILO,
            "nvidia/nemotron-3-ultra-550b-a55b:free",
            None,
            None,
        )
        .capped(Requests, 4800),
        channel(
            "gemini-3.5-flash-lite",
            Some(12),
            GEMINI,
            "gemini-3.5-flash-lite",
            Some(C::Gemini),
            Some("~500 requests a day"),
        )
        .capped(Requests, 500),
        channel(
            "nim-nemotron-super",
            Some(7),
            NIM,
            "nvidia/nemotron-3-super-120b-a12b",
            Some(C::Nim),
            None,
        ),
        channel(
            "mercury-2.5",
            Some(7),
            INCEPTION,
            "mercury-2.5",
            Some(C::Inception),
            Some("100M tokens once"),
        ),
        channel(
            "groq-gpt-oss-120b",
            Some(4),
            GROQ,
            "openai/gpt-oss-120b",
            Some(C::Groq),
            Some("1K requests, 200K tokens a day"),
        )
        .capped(Tokens, 200_000),
        cloudflare,
        channel(
            "glm-4.7-flash",
            None,
            ZAI,
            "glm-4.7-flash",
            Some(C::Zai),
            Some("concurrency 1, often overloaded"),
        ),
        channel(
            "glm-4.5-flash",
            None,
            ZAI,
            "glm-4.5-flash",
            Some(C::Zai),
            Some("concurrency 1"),
        ),
    ]
}

/// Providers for models outside the chain, asked for as `<provider>/<model>`.
fn provider(name: &str) -> Option<(Option<&'static str>, Option<CredentialName>)> {
    use CredentialName as C;
    Some(match name {
        "kilo" => (Some(KILO), None),
        "nim" => (Some(NIM), Some(C::Nim)),
        "gemini" => (Some(GEMINI), Some(C::Gemini)),
        "inception" => (Some(INCEPTION), Some(C::Inception)),
        "zai" => (Some(ZAI), Some(C::Zai)),
        "groq" => (Some(GROQ), Some(C::Groq)),
        // Bun looks the name up in a plain object, so the members of
        // `Object.prototype` count as providers with no base, and `chat` throws.
        "constructor"
        | "__proto__"
        | "toString"
        | "toLocaleString"
        | "valueOf"
        | "hasOwnProperty"
        | "isPrototypeOf"
        | "propertyIsEnumerable"
        | "__defineGetter__"
        | "__defineSetter__"
        | "__lookupGetter__"
        | "__lookupSetter__" => (None, None),
        _ => return None,
    })
}

/// The channels a model id asks for:
///  - `free-auto` (or anything unknown) = the whole chain;
///  - `free-auto:<id>` = the chain from that channel on;
///  - a channel id = that channel alone;
///  - `<provider>/<model>` = that model on that provider, outside the chain.
pub fn chain_for(model: Option<&str>) -> Vec<FreeChannel> {
    let id = model.unwrap_or("free-auto");
    let mut all = free_channels();
    if let Some(at) = all.iter().position(|c| c.id == id) {
        return vec![all.swap_remove(at)];
    }
    if let Some((prefix, name)) = id.split_once('/') {
        if let (false, false, Some((base, key))) =
            (prefix.is_empty(), name.is_empty(), provider(prefix))
        {
            return vec![FreeChannel {
                id: id.to_owned().into(),
                aa: None,
                base: base.map(Cow::from),
                model: name.to_owned().into(),
                key,
                account_key: None,
                cap: None,
                daily_neurons: None,
                note: None,
            }];
        }
    }
    if let Some(from) = id.strip_prefix("free-auto:") {
        if let Some(at) = all.iter().position(|c| c.id == from) {
            return all.split_off(at);
        }
    }
    all
}
