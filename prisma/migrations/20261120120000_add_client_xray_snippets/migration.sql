CREATE TABLE "client_xray_snippets" (
    "name" VARCHAR(255) NOT NULL,
    "snippet" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "client_xray_snippets_pkey" PRIMARY KEY ("name")
);
