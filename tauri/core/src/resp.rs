//! Small response builders shared by the routes, the proxy and the listeners.
use crate::error::AppError;
use axum::body::Body;
use axum::http::{header, HeaderName, HeaderValue, Response, StatusCode};
use serde_json::{json, Value};

pub type Resp = Response<Body>;

pub fn status(code: u16) -> StatusCode {
    StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
}

/// A plain text answer, never cached.
pub fn text(code: u16, body: impl Into<Body>) -> Resp {
    let mut r = Response::new(body.into());
    *r.status_mut() = status(code);
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r
}

pub fn json_bytes(code: u16, body: Vec<u8>) -> Resp {
    let mut r = Response::new(Body::from(body));
    *r.status_mut() = status(code);
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r
}

/// A JSON answer, never cached.
pub fn json(code: u16, v: &Value) -> Resp {
    json_bytes(code, serde_json::to_vec(v).unwrap_or_else(|_| b"{}".to_vec()))
}

/// An error answer, `{"error": message}`, with the given code, else the error's own status, else 500.
pub fn fail(err: &AppError, code: Option<u16>) -> Resp {
    json(code.or(err.status).unwrap_or(500), &json!({ "error": err.message }))
}

pub fn set(r: &mut Resp, name: &str, value: &str) {
    if let (Ok(n), Ok(v)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(value)) {
        r.headers_mut().insert(n, v);
    }
}

pub fn with(mut r: Resp, headers: &[(&str, &str)]) -> Resp {
    for (k, v) in headers {
        set(&mut r, k, v);
    }
    r
}
