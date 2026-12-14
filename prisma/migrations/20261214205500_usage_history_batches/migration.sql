CREATE TABLE "nodes_user_usage_batches" (
    "id" UUID NOT NULL PRIMARY KEY,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX "nodes_user_usage_batches_created_at_idx"
    ON "nodes_user_usage_batches" ("created_at");
