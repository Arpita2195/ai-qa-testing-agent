-- Migration 025: Configurable Independent AI Reviewer Provider & Base URL
-- Preserves existing Groq default for all configured projects.

ALTER TABLE project_ai_configurations
  ADD COLUMN IF NOT EXISTS review_provider VARCHAR(30) DEFAULT 'groq'
    CHECK (review_provider IN ('gemini', 'openai', 'ollama', 'groq')),
  ADD COLUMN IF NOT EXISTS review_base_url VARCHAR(500);
