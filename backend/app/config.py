from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_name: str = "VeriDoc AI API"
    gemini_api_key: str = ""
    gemini_model: str = "gemini-helium"
    gemini_embedding_model: str = "gemini-embedding-001"
    sqlite_path: str = str(Path(__file__).resolve().parent.parent / "data" / "veridoc.db")
    upload_dir: str = str(Path(__file__).resolve().parent.parent / "uploads")
    cors_origins: str = "http://127.0.0.1:5173,http://localhost:5173"
    webhook_signing_secret: str = "dev-veridoc-hmac-secret-change-in-production"
    default_webhook_target_url: str = "https://plastistock.example.com/webhooks/veridoc"
    max_job_attempts: int = 3

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def live_gemini_enabled(self) -> bool:
        return bool(self.gemini_api_key.strip())


settings = Settings()
