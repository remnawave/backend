-- AlterTable
ALTER TABLE "subscription_templates" ADD COLUMN     "remote_url" VARCHAR(2048),
ADD COLUMN     "remote_update_interval_minutes" INTEGER,
ADD COLUMN     "remote_revision" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "remote_status" VARCHAR(32),
ADD COLUMN     "remote_last_checked_at" TIMESTAMP(3),
ADD COLUMN     "remote_last_synced_at" TIMESTAMP(3),
ADD COLUMN     "remote_last_content_updated_at" TIMESTAMP(3),
ADD COLUMN     "remote_next_sync_at" TIMESTAMP(3),
ADD COLUMN     "remote_etag" VARCHAR(512),
ADD COLUMN     "remote_last_modified" VARCHAR(128),
ADD COLUMN     "remote_content_sha256" VARCHAR(64),
ADD COLUMN     "remote_last_error" TEXT,
ADD COLUMN     "remote_failure_count" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "subscription_templates_remote_next_sync_at_idx" ON "subscription_templates"("remote_next_sync_at");
