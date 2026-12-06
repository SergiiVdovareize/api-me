-- AlterTable
ALTER TABLE "CatcastProfile" ADD COLUMN "settings" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN "settingsUpdatedAt" BIGINT NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "CatcastSyncHistory" ADD COLUMN "providers" JSONB,
ADD COLUMN "year" VARCHAR(16),
ADD COLUMN "type" VARCHAR(32),
ADD COLUMN "imdb" VARCHAR(32),
ADD COLUMN "deletedAt" BIGINT;

-- AlterTable
ALTER TABLE "CatcastSyncFavorite" ADD COLUMN "providers" JSONB,
ADD COLUMN "year" VARCHAR(16),
ADD COLUMN "type" VARCHAR(32),
ADD COLUMN "imdb" VARCHAR(32);
