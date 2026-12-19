//! One error type for the whole server. It carries an optional HTTP status (what the browser gets),
//! an optional system error code (ECONNRESET and friends, used to decide whether a request is worth retrying)
//! and a flag for "the provider answered with an HTTP error".
use std::fmt;

#[derive(Debug, Clone)]
pub struct AppError {
    pub status: Option<u16>,
    pub code: Option<&'static str>,
    pub http: bool,
    pub message: String,
}

pub type Res<T> = Result<T, AppError>;

impl AppError {
    pub fn new(message: impl Into<String>) -> Self {
        AppError { status: None, code: None, http: false, message: message.into() }
    }
    pub fn status(status: u16, message: impl Into<String>) -> Self {
        AppError { status: Some(status), code: None, http: false, message: message.into() }
    }
    /// The provider answered with an HTTP error status.
    pub fn http(status: u16) -> Self {
        AppError { status: Some(status), code: None, http: true, message: format!("HTTP {status}") }
    }
    pub fn http_msg(status: u16, message: impl Into<String>) -> Self {
        AppError { status: Some(status), code: None, http: true, message: message.into() }
    }
    pub fn coded(code: &'static str, message: impl Into<String>) -> Self {
        AppError { status: None, code: Some(code), http: false, message: message.into() }
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AppError {}

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        use std::io::ErrorKind::*;
        let code = match e.kind() {
            ConnectionRefused => Some("ECONNREFUSED"),
            TimedOut => Some("ETIMEDOUT"),
            ConnectionReset | ConnectionAborted | BrokenPipe | UnexpectedEof => Some("ECONNRESET"),
            _ => None,
        };
        AppError { status: None, code, http: false, message: e.to_string() }
    }
}

impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self {
        AppError::new(e.to_string())
    }
}
