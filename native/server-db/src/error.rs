use std::fmt;

#[derive(Debug)]
pub enum Error {
    Sqlite(rusqlite::Error),
    Io(std::io::Error),
    Other(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            // The bare SQLite message, which is what Bun's `SQLiteError` carries.
            Error::Sqlite(rusqlite::Error::SqliteFailure(_, Some(message))) => f.write_str(message),
            Error::Sqlite(rusqlite::Error::SqlInputError { msg, .. }) => f.write_str(msg),
            Error::Sqlite(e) => e.fmt(f),
            Error::Io(e) => e.fmt(f),
            Error::Other(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for Error {}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Error::Sqlite(e)
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e)
    }
}
