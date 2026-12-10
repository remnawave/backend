-- AlterTable
ALTER TABLE "subscription_templates"
ADD COLUMN     "admin_revision" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "remote_validator_url" VARCHAR(2048);
