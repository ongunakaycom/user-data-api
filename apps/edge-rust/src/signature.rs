use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::fmt;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SignatureError {
    MissingTimestamp,
    InvalidTimestamp,
    StaleTimestamp,
    MissingSignature,
    InvalidFormat,
    InvalidSignature,
}

impl SignatureError {
    pub fn code(self) -> &'static str {
        match self {
            SignatureError::MissingTimestamp => "missing_timestamp",
            SignatureError::InvalidTimestamp => "invalid_timestamp",
            SignatureError::StaleTimestamp => "stale_timestamp",
            SignatureError::MissingSignature => "missing_signature",
            SignatureError::InvalidFormat => "invalid_signature_format",
            SignatureError::InvalidSignature => "invalid_signature",
        }
    }
}

impl fmt::Display for SignatureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

/// Signs `"{timestamp}.{raw_body}"` with HMAC-SHA256.
/// Returns `sha256=<lowercase hex>`.
#[cfg(test)]
pub(crate) fn sign(secret: &str, timestamp: &str, body: &[u8]) -> String {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).expect("hmac accepts any key size");
    mac.update(timestamp.as_bytes());
    mac.update(b".");
    mac.update(body);
    format!("sha256={}", hex::encode(mac.finalize().into_bytes()))
}

/// Verifies the timestamp freshness window and the HMAC in constant time over
/// the exact raw body bytes (never over a re-serialized JSON payload).
pub(crate) fn verify(
    secret: &str,
    timestamp_header: Option<&str>,
    signature_header: Option<&str>,
    body: &[u8],
    tolerance_secs: u64,
    now_epoch_secs: u64,
) -> Result<(), SignatureError> {
    let timestamp = timestamp_header
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or(SignatureError::MissingTimestamp)?;
    let timestamp_value: u64 = timestamp
        .parse()
        .map_err(|_| SignatureError::InvalidTimestamp)?;
    let skew = now_epoch_secs.abs_diff(timestamp_value);
    if skew > tolerance_secs {
        return Err(SignatureError::StaleTimestamp);
    }

    let signature = signature_header
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or(SignatureError::MissingSignature)?;
    let hex_part = signature
        .strip_prefix("sha256=")
        .ok_or(SignatureError::InvalidFormat)?;
    let provided = hex::decode(hex_part).map_err(|_| SignatureError::InvalidFormat)?;
    if provided.len() != 32 {
        return Err(SignatureError::InvalidFormat);
    }

    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).expect("hmac accepts any key size");
    mac.update(timestamp.as_bytes());
    mac.update(b".");
    mac.update(body);
    mac.verify_slice(&provided)
        .map_err(|_| SignatureError::InvalidSignature)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "test-secret";
    const BODY: &[u8] = br#"{"type":"order.created","data":{"id":1}}"#;
    const TS: &str = "1700000000";

    #[test]
    fn accepts_a_valid_signature() {
        let signature = sign(SECRET, TS, BODY);
        assert!(signature.starts_with("sha256="));
        assert_eq!(
            verify(SECRET, Some(TS), Some(&signature), BODY, 300, 1_700_000_050),
            Ok(())
        );
    }

    #[test]
    fn rejects_tampered_body_or_wrong_secret() {
        let signature = sign(SECRET, TS, BODY);
        assert_eq!(
            verify(
                SECRET,
                Some(TS),
                Some(&signature),
                b"tampered",
                300,
                1_700_000_050
            ),
            Err(SignatureError::InvalidSignature)
        );
        assert_eq!(
            verify(
                "other-secret",
                Some(TS),
                Some(&signature),
                BODY,
                300,
                1_700_000_050
            ),
            Err(SignatureError::InvalidSignature)
        );
    }

    #[test]
    fn rejects_stale_and_future_timestamps() {
        let signature = sign(SECRET, TS, BODY);
        assert_eq!(
            verify(SECRET, Some(TS), Some(&signature), BODY, 300, 1_700_000_301),
            Err(SignatureError::StaleTimestamp)
        );
        assert_eq!(
            verify(
                SECRET,
                Some("1700001000"),
                Some(&signature),
                BODY,
                300,
                1_700_000_000
            ),
            Err(SignatureError::StaleTimestamp)
        );
    }

    #[test]
    fn rejects_missing_or_malformed_headers() {
        let signature = sign(SECRET, TS, BODY);
        assert_eq!(
            verify(SECRET, None, Some(&signature), BODY, 300, 1_700_000_000),
            Err(SignatureError::MissingTimestamp)
        );
        assert_eq!(
            verify(
                SECRET,
                Some("abc"),
                Some(&signature),
                BODY,
                300,
                1_700_000_000
            ),
            Err(SignatureError::InvalidTimestamp)
        );
        assert_eq!(
            verify(SECRET, Some(TS), None, BODY, 300, 1_700_000_000),
            Err(SignatureError::MissingSignature)
        );
        assert_eq!(
            verify(SECRET, Some(TS), Some("md5=abcd"), BODY, 300, 1_700_000_000),
            Err(SignatureError::InvalidFormat)
        );
        assert_eq!(
            verify(
                SECRET,
                Some(TS),
                Some("sha256=zzzz"),
                BODY,
                300,
                1_700_000_000
            ),
            Err(SignatureError::InvalidFormat)
        );
    }
}
