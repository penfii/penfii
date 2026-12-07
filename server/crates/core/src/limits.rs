/// The default inline MCP file size, in decoded bytes.
pub const MCP_SMALL_FILE_DEFAULT_BYTES: usize = 256 * 1024;
/// The largest configurable inline size. See docs/configuration.md for the wire and memory budget.
pub const MCP_SMALL_FILE_MAX_BYTES: usize = 512 * 1024;

/// Operator limits. Missing, empty or `0` session and message limits stay unset.
#[derive(Debug, Clone)]
pub struct Limits {
    pub session_ttl_seconds: Option<i64>,
    pub message_body_max_bytes: Option<i64>,
    pub invite_ttl_seconds: Option<i64>,
    pub file_max_bytes: Option<i64>,
    pub mcp_small_file_max_bytes: Option<usize>,
    pub message_file_max_count: Option<i64>,
    pub message_file_max_bytes: Option<i64>,
    pub login_throttle: ThrottleLimits,
    pub long_session: LongSession,
}

/// The "keep me signed in" web session (FEA-182). A person who chooses it gets a session that ends
/// at the earlier of `max_age_seconds` after sign-in (never extended) and `idle_seconds` after the
/// last activity. The ordinary session (`session_ttl_seconds`) is not touched by these settings.
/// `PENFII_LONG_SESSION_ENABLED` (default on), `PENFII_LONG_SESSION_MAX_AGE_SECONDS` (default 30
/// days) and `PENFII_LONG_SESSION_IDLE_SECONDS` (default 7 days).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LongSession {
    pub enabled: bool,
    pub max_age_seconds: i64,
    pub idle_seconds: i64,
}

impl Default for LongSession {
    fn default() -> Self {
        Self {
            enabled: true,
            max_age_seconds: 30 * 24 * 3600,
            idle_seconds: 7 * 24 * 3600,
        }
    }
}

/// Seconds of the longest value: the web cookie and the database columns hold these as 32-bit
/// numbers (`idle_seconds` is an integer), and ten years is far beyond any sensible session.
const LONG_SESSION_CEILING_SECONDS: i64 = 10 * 365 * 24 * 3600;

impl LongSession {
    pub fn from_lookup(lookup: crate::config::Lookup<'_>) -> Result<Self, String> {
        use crate::config::{boolean, integer};
        let defaults = Self::default();
        let seconds = |name: &str, default: i64| -> Result<i64, String> {
            match integer(lookup, name, 1)? {
                Some(value) if value > LONG_SESSION_CEILING_SECONDS => Err(format!(
                    "{name} must be at most {LONG_SESSION_CEILING_SECONDS} seconds, got {value}"
                )),
                Some(value) => Ok(value),
                None => Ok(default),
            }
        };
        Ok(Self {
            enabled: boolean(lookup, "PENFII_LONG_SESSION_ENABLED")?.unwrap_or(defaults.enabled),
            max_age_seconds: seconds(
                "PENFII_LONG_SESSION_MAX_AGE_SECONDS",
                defaults.max_age_seconds,
            )?,
            idle_seconds: seconds("PENFII_LONG_SESSION_IDLE_SECONDS", defaults.idle_seconds)?,
        })
    }

    /// The inactivity window in effect: a window longer than the absolute lifetime could never be
    /// reached, so it is the lifetime.
    pub fn effective_idle_seconds(&self) -> i64 {
        self.idle_seconds.min(self.max_age_seconds)
    }
}

impl Limits {
    /// Reads the limits from the environment. Not set (or empty) leaves a limit unset, as does `0`; a value that is
    /// not a whole number, or is negative, stops the start (see [`crate::config`]).
    pub fn from_env() -> Result<Self, String> {
        Self::from_lookup(&crate::config::process_env)
    }

    pub fn from_lookup(lookup: crate::config::Lookup<'_>) -> Result<Self, String> {
        use crate::config::integer;
        let positive = |name: &str| -> Result<Option<i64>, String> {
            Ok(integer(lookup, name, 0)?.filter(|value| *value > 0))
        };
        let file_max_bytes = positive("PENFII_FILE_MAX_BYTES")?;
        const MCP_LIMIT: &str = "PENFII_MCP_SMALL_FILE_MAX_BYTES";
        let mcp_small_file_max_bytes = integer(lookup, MCP_LIMIT, 1)?;
        if let Some(value) = mcp_small_file_max_bytes {
            if value > MCP_SMALL_FILE_MAX_BYTES as i64 {
                return Err(format!(
                    "{MCP_LIMIT} must be at most {MCP_SMALL_FILE_MAX_BYTES} bytes, got {value}"
                ));
            }
            if let Some(core) = file_max_bytes
                && value > core
            {
                return Err(format!(
                    "{MCP_LIMIT} ({value}) exceeds PENFII_FILE_MAX_BYTES ({core})"
                ));
            }
        }
        Ok(Self {
            session_ttl_seconds: positive("PENFII_SESSION_TTL_SECONDS")?,
            message_body_max_bytes: positive("PENFII_MESSAGE_BODY_MAX_BYTES")?,
            invite_ttl_seconds: integer(lookup, "PENFII_INVITE_TTL_SECONDS", 0)?,
            file_max_bytes,
            mcp_small_file_max_bytes: mcp_small_file_max_bytes.map(|value| value as usize),
            message_file_max_count: positive("PENFII_MESSAGE_FILE_MAX_COUNT")?,
            message_file_max_bytes: positive("PENFII_MESSAGE_FILE_MAX_BYTES")?,
            login_throttle: ThrottleLimits::default(),
            long_session: LongSession::from_lookup(lookup)?,
        })
    }

    /// A smaller operator file limit also bounds the default inline limit. An unset file limit
    /// does not enable uploads (Core still requires it) or disable downloads of existing files.
    pub fn effective_mcp_small_file_max_bytes(&self) -> usize {
        let inline = self
            .mcp_small_file_max_bytes
            .unwrap_or(MCP_SMALL_FILE_DEFAULT_BYTES);
        self.file_max_bytes
            .and_then(|core| usize::try_from(core).ok())
            .map_or(inline, |core| core.min(inline))
    }
}

/// How many failed password proofs a key may make in a window before it is locked for that long.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Bucket {
    pub max_failures: i32,
    pub window_seconds: i64,
}

/// The three counters of a sign-in. A failed attempt counts against all of them; the first one that
/// is full refuses the next attempt.
///
/// - `account_address`: one e-mail from one address. Small, so that guessing a password from one
///   place stops quickly, yet another address cannot lock the person out by typing their e-mail.
/// - `account`: one e-mail from anywhere. Larger, so a guess spread over many addresses still stops,
///   while a single address cannot reach it.
/// - `address`: one address for any e-mail (also counts OAuth sign-in starts). Shared addresses
///   (offices, proxies) are common, so it is the largest per attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ThrottleLimits {
    pub account_address: Bucket,
    pub account: Bucket,
    pub address: Bucket,
}

impl Default for ThrottleLimits {
    fn default() -> Self {
        let window_seconds = 15 * 60;
        Self {
            account_address: Bucket {
                max_failures: 5,
                window_seconds,
            },
            account: Bucket {
                max_failures: 20,
                window_seconds,
            },
            address: Bucket {
                max_failures: 30,
                window_seconds,
            },
        }
    }
}

impl ThrottleLimits {
    /// `PENFII_LOGIN_THROTTLE_{ACCOUNT_ADDRESS,ACCOUNT,ADDRESS}_{FAILURES,WINDOW_SECONDS}`. Unset keeps
    /// the default; a value that is not a positive integer is an error, not a silent default.
    pub fn from_env() -> Result<Self, String> {
        Self::from_lookup(|name| crate::config::get(&crate::config::process_env, name))
    }

    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let defaults = Self::default();
        let read = |prefix: &str, default: Bucket| -> Result<Bucket, String> {
            let number = |suffix: &str, default: i64| -> Result<i64, String> {
                let name = format!("PENFII_LOGIN_THROTTLE_{prefix}_{suffix}");
                match lookup(&name) {
                    None => Ok(default),
                    Some(raw) => raw
                        .trim()
                        .parse::<i64>()
                        .ok()
                        .filter(|value| (1..=i64::from(i32::MAX)).contains(value))
                        .ok_or_else(|| format!("{name} must be a positive integer, got {raw:?}")),
                }
            };
            Ok(Bucket {
                max_failures: number("FAILURES", i64::from(default.max_failures))? as i32,
                window_seconds: number("WINDOW_SECONDS", default.window_seconds)?,
            })
        };
        Ok(Self {
            account_address: read("ACCOUNT_ADDRESS", defaults.account_address)?,
            account: read("ACCOUNT", defaults.account)?,
            address: read("ADDRESS", defaults.address)?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lookup<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_owned())
        }
    }

    #[test]
    fn the_defaults_are_5_per_account_and_address_20_per_account_30_per_address_in_15_minutes() {
        let limits = ThrottleLimits::from_lookup(lookup(&[])).unwrap();
        assert_eq!(limits, ThrottleLimits::default());
        assert_eq!(
            (
                limits.account_address.max_failures,
                limits.account_address.window_seconds
            ),
            (5, 900)
        );
        assert_eq!(
            (limits.account.max_failures, limits.account.window_seconds),
            (20, 900)
        );
        assert_eq!(
            (limits.address.max_failures, limits.address.window_seconds),
            (30, 900)
        );
    }

    #[test]
    fn every_threshold_and_window_can_be_set() {
        let limits = ThrottleLimits::from_lookup(lookup(&[
            ("PENFII_LOGIN_THROTTLE_ACCOUNT_ADDRESS_FAILURES", "3"),
            ("PENFII_LOGIN_THROTTLE_ACCOUNT_ADDRESS_WINDOW_SECONDS", "60"),
            ("PENFII_LOGIN_THROTTLE_ACCOUNT_FAILURES", "10"),
            ("PENFII_LOGIN_THROTTLE_ACCOUNT_WINDOW_SECONDS", "120"),
            ("PENFII_LOGIN_THROTTLE_ADDRESS_FAILURES", "100"),
            ("PENFII_LOGIN_THROTTLE_ADDRESS_WINDOW_SECONDS", "3600"),
        ]))
        .unwrap();
        assert_eq!(
            limits.account_address,
            Bucket {
                max_failures: 3,
                window_seconds: 60
            }
        );
        assert_eq!(
            limits.account,
            Bucket {
                max_failures: 10,
                window_seconds: 120
            }
        );
        assert_eq!(
            limits.address,
            Bucket {
                max_failures: 100,
                window_seconds: 3600
            }
        );
    }

    #[test]
    fn a_value_that_is_not_a_positive_integer_is_an_error() {
        for bad in ["0", "-1", "five", "", "2147483648", "1.5"] {
            let error = ThrottleLimits::from_lookup(lookup(&[(
                "PENFII_LOGIN_THROTTLE_ACCOUNT_FAILURES",
                bad,
            )]))
            .unwrap_err();
            assert!(
                error.contains("PENFII_LOGIN_THROTTLE_ACCOUNT_FAILURES"),
                "{error}"
            );
        }
    }
}

#[cfg(test)]
mod inline_file_config_tests {
    use super::*;

    const INLINE: &str = "PENFII_MCP_SMALL_FILE_MAX_BYTES";

    fn parse(inline: Option<&str>, core: Option<&str>) -> Result<Limits, String> {
        Limits::from_lookup(&|name| match name {
            INLINE => inline.map(str::to_owned),
            "PENFII_FILE_MAX_BYTES" => core.map(str::to_owned),
            _ => None,
        })
    }

    #[test]
    fn inline_configuration_accepts_defaults_and_the_safe_range() {
        assert_eq!(
            parse(None, None)
                .unwrap()
                .effective_mcp_small_file_max_bytes(),
            262_144
        );
        assert_eq!(
            parse(Some(" "), Some("40"))
                .unwrap()
                .effective_mcp_small_file_max_bytes(),
            40
        );
        for (raw, expected) in [("1", 1), ("524288", 524_288)] {
            assert_eq!(
                parse(Some(raw), Some("524288"))
                    .unwrap()
                    .effective_mcp_small_file_max_bytes(),
                expected
            );
        }
    }

    #[test]
    fn inline_configuration_rejects_invalid_values_at_startup() {
        for invalid in ["0", "-1", "abc", "9223372036854775808", "524289"] {
            let error = parse(Some(invalid), None).unwrap_err();
            assert!(error.contains(INLINE) && error.contains(invalid), "{error}");
        }
        let core_error = parse(Some("100"), Some("99")).unwrap_err();
        assert!(core_error.contains(INLINE) && core_error.contains("PENFII_FILE_MAX_BYTES"));
    }
}
