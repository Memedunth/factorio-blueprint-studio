//! Small JSON reader and writer: the interface of the search is two JSON texts in and one out, and the workspace has no
//! JSON dependency. Numbers are read by `str::parse::<f64>` and written by `{}`; both are exact for `f64`.

use std::fmt::Write;

#[derive(Clone, Debug, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Number(f64),
    Text(String),
    List(Vec<Json>),
    /// Fields in the order of the text.
    Object(Vec<(String, Json)>),
}

/// Nesting limit: the reader is recursive.
const MAX_DEPTH: usize = 64;

impl Json {
    pub fn parse(text: &str) -> Result<Json, String> {
        let mut reader = Reader {
            bytes: text.as_bytes(),
            text,
            at: 0,
        };
        let value = reader.value(0)?;
        reader.space();
        if reader.at != text.len() {
            return Err(reader.error("unexpected text after the value"));
        }
        Ok(value)
    }

    /// Field of an object; absent and `null` fields are the same.
    pub fn get(&self, name: &str) -> Option<&Json> {
        match self {
            Json::Object(fields) => fields
                .iter()
                .find(|(key, value)| key == name && *value != Json::Null)
                .map(|(_, value)| value),
            _ => None,
        }
    }

    pub fn field(&self, name: &str) -> Result<&Json, String> {
        self.get(name).ok_or_else(|| format!("no field {name}"))
    }

    pub fn list(&self, name: &str) -> Result<&[Json], String> {
        match self.field(name)? {
            Json::List(items) => Ok(items),
            _ => Err(format!("{name} is not a list")),
        }
    }

    pub fn as_number(&self) -> Result<f64, String> {
        match self {
            Json::Number(value) => Ok(*value),
            other => Err(format!("expected a number, got {other:?}")),
        }
    }

    pub fn as_int(&self) -> Result<i32, String> {
        let value = self.as_number()?;
        if value.fract() != 0.0 || value.abs() > 1e9 {
            return Err(format!("{value} is not a small integer"));
        }
        Ok(value as i32)
    }

    pub fn number(&self, name: &str) -> Result<f64, String> {
        self.field(name)?
            .as_number()
            .map_err(|error| format!("{name}: {error}"))
    }

    pub fn int(&self, name: &str) -> Result<i32, String> {
        self.field(name)?
            .as_int()
            .map_err(|error| format!("{name}: {error}"))
    }

    /// Absent is `false`.
    pub fn flag(&self, name: &str) -> bool {
        self.get(name) == Some(&Json::Bool(true))
    }

    pub fn ints(&self) -> Result<Vec<i32>, String> {
        match self {
            Json::List(items) => items.iter().map(Json::as_int).collect(),
            _ => Err("expected a list of integers".into()),
        }
    }
}

struct Reader<'a> {
    bytes: &'a [u8],
    text: &'a str,
    at: usize,
}

impl Reader<'_> {
    fn error(&self, message: &str) -> String {
        format!("JSON at {}: {message}", self.at)
    }

    fn space(&mut self) {
        while matches!(self.bytes.get(self.at), Some(b' ' | b'\n' | b'\r' | b'\t')) {
            self.at += 1;
        }
    }

    fn eat(&mut self, byte: u8) -> bool {
        self.space();
        let found = self.bytes.get(self.at) == Some(&byte);
        self.at += usize::from(found);
        found
    }

    fn word(&mut self, word: &str, value: Json) -> Result<Json, String> {
        if !self.bytes[self.at..].starts_with(word.as_bytes()) {
            return Err(self.error("unknown word"));
        }
        self.at += word.len();
        Ok(value)
    }

    fn value(&mut self, depth: usize) -> Result<Json, String> {
        if depth > MAX_DEPTH {
            return Err(self.error("nested too deep"));
        }
        self.space();
        match self.bytes.get(self.at) {
            Some(b'n') => self.word("null", Json::Null),
            Some(b't') => self.word("true", Json::Bool(true)),
            Some(b'f') => self.word("false", Json::Bool(false)),
            Some(b'"') => self.string().map(Json::Text),
            Some(b'[') => {
                self.at += 1;
                let mut items = Vec::new();
                if self.eat(b']') {
                    return Ok(Json::List(items));
                }
                loop {
                    items.push(self.value(depth + 1)?);
                    if self.eat(b']') {
                        return Ok(Json::List(items));
                    }
                    if !self.eat(b',') {
                        return Err(self.error("expected , or ]"));
                    }
                }
            }
            Some(b'{') => {
                self.at += 1;
                let mut fields = Vec::new();
                if self.eat(b'}') {
                    return Ok(Json::Object(fields));
                }
                loop {
                    self.space();
                    let name = self.string()?;
                    if !self.eat(b':') {
                        return Err(self.error("expected :"));
                    }
                    fields.push((name, self.value(depth + 1)?));
                    if self.eat(b'}') {
                        return Ok(Json::Object(fields));
                    }
                    if !self.eat(b',') {
                        return Err(self.error("expected , or }"));
                    }
                }
            }
            Some(b'-' | b'0'..=b'9') => {
                let start = self.at;
                while matches!(
                    self.bytes.get(self.at),
                    Some(b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')
                ) {
                    self.at += 1;
                }
                self.text[start..self.at]
                    .parse()
                    .map(Json::Number)
                    .map_err(|_| self.error("bad number"))
            }
            _ => Err(self.error("expected a value")),
        }
    }

    fn string(&mut self) -> Result<String, String> {
        if self.bytes.get(self.at) != Some(&b'"') {
            return Err(self.error("expected a string"));
        }
        self.at += 1;
        let mut out = String::new();
        loop {
            let start = self.at;
            while !matches!(self.bytes.get(self.at), None | Some(b'"' | b'\\')) {
                self.at += 1;
            }
            out.push_str(&self.text[start..self.at]);
            match self.bytes.get(self.at) {
                Some(b'"') => {
                    self.at += 1;
                    return Ok(out);
                }
                Some(_) => {
                    let escaped = self.bytes.get(self.at + 1).copied();
                    self.at += 2;
                    out.push(match escaped {
                        Some(byte @ (b'"' | b'\\' | b'/')) => char::from(byte),
                        Some(b'n') => '\n',
                        Some(b't') => '\t',
                        Some(b'r') => '\r',
                        // Names of items and recipes need no other escapes.
                        _ => return Err(self.error("unsupported escape")),
                    });
                }
                None => return Err(self.error("unfinished string")),
            }
        }
    }
}

/// `[1,2,3]`.
pub fn write_ints<T: std::fmt::Display>(out: &mut String, values: impl IntoIterator<Item = T>) {
    out.push('[');
    for (index, value) in values.into_iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        let _ = write!(out, "{value}");
    }
    out.push(']');
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_of_every_kind_are_read() {
        let value =
            Json::parse(r#" {"a": [1, -2.5e-3, true, null], "b": {"c": "x\"y"}, "d": []} "#)
                .unwrap();
        assert_eq!(value.list("a").unwrap()[1], Json::Number(-2.5e-3));
        assert_eq!(
            value.field("b").unwrap().get("c"),
            Some(&Json::Text("x\"y".into()))
        );
        assert!(value.list("d").unwrap().is_empty());
        assert!(value.get("missing").is_none());
        for bad in ["", "[1,]", "{\"a\" 1}", "[1] 2", "\"a", "nul", "[1"] {
            assert!(Json::parse(bad).is_err(), "{bad}");
        }
        assert!(Json::parse(&"[".repeat(1000)).is_err());
    }

    #[test]
    fn numbers_survive_the_round_trip() {
        for value in [
            0.1,
            1.0 / 3.0,
            1e-7,
            10.884_353_741_496_6,
            f64::from(u32::MAX),
        ] {
            assert_eq!(Json::parse(&value.to_string()), Ok(Json::Number(value)));
        }
        let mut out = String::new();
        write_ints(&mut out, [1, 2]);
        assert_eq!(out, "[1,2]");
    }
}
