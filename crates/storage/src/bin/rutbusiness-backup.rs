use rutbusiness_storage::{
    ExportMetadata, PostgresAdmin, SqliteAdapter, export_bundle, read_bundle, restore_bundle,
    write_bundle_atomic,
};
use std::{collections::HashMap, env, fs::OpenOptions, path::Path};
use uuid::Uuid;

const POSTGRES_ADMIN_ENV: &str = "RUTBUSINESS_POSTGRES_ADMIN_URL";

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("rutbusiness-backup: {error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut arguments = env::args().skip(1);
    let action = arguments.next().ok_or_else(usage)?;
    let backend = arguments.next().ok_or_else(usage)?;
    let options = parse_options(arguments.collect())?;
    match (action.as_str(), backend.as_str()) {
        ("export", "sqlite") => export_sqlite(&options).await,
        ("export", "postgres") => export_postgres(&options).await,
        ("restore", "sqlite") => restore_sqlite(&options).await,
        ("restore", "postgres") => restore_postgres(&options).await,
        _ => Err(usage().into()),
    }
}

async fn export_sqlite(
    options: &HashMap<String, String>,
) -> Result<(), Box<dyn std::error::Error>> {
    exact_options(
        options,
        &["database", "space", "output", "export-id", "created-at"],
    )?;
    let database = Path::new(required(options, "database")?);
    if !database.is_file() {
        return Err("SQLite source must be an existing regular file".into());
    }
    let space_id = parse_uuid(required(options, "space")?, "space")?;
    let adapter = SqliteAdapter::connect(database).await?;
    let bytes = export_bundle(&adapter, space_id, export_metadata(options)?).await?;
    adapter.close().await;
    write_bundle_atomic(required(options, "output")?, &bytes)?;
    println!("created {}", required(options, "output")?);
    Ok(())
}

async fn export_postgres(
    options: &HashMap<String, String>,
) -> Result<(), Box<dyn std::error::Error>> {
    exact_options(options, &["space", "output", "export-id", "created-at"])?;
    let space_id = parse_uuid(required(options, "space")?, "space")?;
    let url = env::var(POSTGRES_ADMIN_ENV).map_err(|_| {
        format!("{POSTGRES_ADMIN_ENV} is required and is read only from the environment")
    })?;
    let admin = PostgresAdmin::connect(&url).await?;
    let bytes = export_bundle(&admin, space_id, export_metadata(options)?).await?;
    admin.close().await;
    write_bundle_atomic(required(options, "output")?, &bytes)?;
    println!("created {}", required(options, "output")?);
    Ok(())
}

async fn restore_sqlite(
    options: &HashMap<String, String>,
) -> Result<(), Box<dyn std::error::Error>> {
    exact_options(options, &["database", "input", "expect-space"])?;
    let expected = parse_uuid(required(options, "expect-space")?, "expect-space")?;
    // Full contract, file, digest, corpus, version, and expected-space validation
    // intentionally happens before the destination file is created.
    let backup = read_bundle(required(options, "input")?, expected)?;
    let database = Path::new(required(options, "database")?);
    reserve_fresh_sqlite(database)?;
    let result = async {
        let adapter = SqliteAdapter::connect(database).await?;
        let restored = restore_bundle(&adapter, &backup).await;
        adapter.close().await;
        restored
    }
    .await;
    if let Err(error) = result {
        cleanup_sqlite(database);
        return Err(error.into());
    }
    println!(
        "restored space {} into fresh SQLite {}",
        backup.manifest().space_id,
        database.display()
    );
    Ok(())
}

async fn restore_postgres(
    options: &HashMap<String, String>,
) -> Result<(), Box<dyn std::error::Error>> {
    exact_options(options, &["input", "expect-space"])?;
    let expected = parse_uuid(required(options, "expect-space")?, "expect-space")?;
    // Validate before connecting or applying migrations to the destination.
    let backup = read_bundle(required(options, "input")?, expected)?;
    let url = env::var(POSTGRES_ADMIN_ENV).map_err(|_| {
        format!("{POSTGRES_ADMIN_ENV} is required and is read only from the environment")
    })?;
    let admin = PostgresAdmin::connect(&url).await?;
    restore_bundle(&admin, &backup).await?;
    admin.close().await;
    println!(
        "restored space {} into fresh empty PostgreSQL schema",
        backup.manifest().space_id
    );
    Ok(())
}

fn export_metadata(
    options: &HashMap<String, String>,
) -> Result<ExportMetadata, Box<dyn std::error::Error>> {
    Ok(ExportMetadata {
        export_id: parse_uuid(required(options, "export-id")?, "export-id")?,
        created_at: required(options, "created-at")?.to_owned(),
    })
}

fn parse_options(values: Vec<String>) -> Result<HashMap<String, String>, String> {
    if !values.len().is_multiple_of(2) {
        return Err(usage());
    }
    let mut options = HashMap::new();
    for pair in values.as_chunks::<2>().0 {
        let key = pair[0]
            .strip_prefix("--")
            .filter(|key| !key.is_empty())
            .ok_or_else(usage)?;
        if options.insert(key.to_owned(), pair[1].clone()).is_some() {
            return Err(format!("duplicate option --{key}"));
        }
    }
    Ok(options)
}

fn exact_options(options: &HashMap<String, String>, expected: &[&str]) -> Result<(), String> {
    for key in options.keys() {
        if !expected.contains(&key.as_str()) {
            return Err(format!("unknown option --{key}\n{}", usage()));
        }
    }
    for key in expected {
        required(options, key)?;
    }
    Ok(())
}

fn required<'a>(options: &'a HashMap<String, String>, key: &str) -> Result<&'a str, String> {
    options
        .get(key)
        .map(String::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("missing --{key}\n{}", usage()))
}

fn parse_uuid(value: &str, label: &str) -> Result<Uuid, String> {
    Uuid::parse_str(value)
        .ok()
        .filter(|parsed| parsed.to_string() == value)
        .ok_or_else(|| format!("--{label} must be a canonical lowercase UUID"))
}

fn reserve_fresh_sqlite(path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(path)
        .map(|_| ())
        .map_err(|error| format!("SQLite restore destination must not exist: {error}").into())
}

fn cleanup_sqlite(path: &Path) {
    let _ = std::fs::remove_file(path);
    let _ = std::fs::remove_file(format!("{}-wal", path.display()));
    let _ = std::fs::remove_file(format!("{}-shm", path.display()));
}

fn usage() -> String {
    format!(
        "usage:\n  rutbusiness-backup export sqlite --database PATH --space UUID --output FILE --export-id UUID --created-at UTC\n  rutbusiness-backup export postgres --space UUID --output FILE --export-id UUID --created-at UTC\n  rutbusiness-backup restore sqlite --database NEW_PATH --input FILE --expect-space UUID\n  rutbusiness-backup restore postgres --input FILE --expect-space UUID\nPostgreSQL reads {POSTGRES_ADMIN_ENV}; database URLs are never accepted on the command line."
    )
}
