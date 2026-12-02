from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    app_env: str = "development"
    database_url: str = "sqlite:///./querymind.db"
    max_rows: int = 500
    query_timeout_seconds: int = 10
    query_deadline_seconds: int = 25
    gemini_timeout_seconds: int = 12
    gemini_retries: int = 0
    upload_dir: str = "./data/uploads"
    max_upload_bytes: int = 50 * 1024 * 1024
    gemini_api_key: str = ""
    gemini_model: str = "gemini-3.5-flash-lite"
    cors_allowed_origins: str = "http://localhost:3000"
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")


settings = Settings()
