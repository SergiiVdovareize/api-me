-- CreateEnum
CREATE TYPE "WeekmapScope" AS ENUM ('WEEK', 'WEEKEND');

-- CreateEnum
CREATE TYPE "WeekmapStatus" AS ENUM ('IDEA', 'PLANNED', 'DONE');

-- CreateTable
CREATE TABLE "weekmap_boards" (
    "id" VARCHAR(64) NOT NULL,
    "key" VARCHAR(16) NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "pin_hash" VARCHAR(256),
    "default_year" SMALLINT NOT NULL,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "weekmap_boards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "weekmap_entries" (
    "id" VARCHAR(64) NOT NULL,
    "board_id" VARCHAR(64) NOT NULL,
    "year" SMALLINT NOT NULL,
    "week_number" SMALLINT NOT NULL,
    "scope" "WeekmapScope" NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "location" VARCHAR(120),
    "notes" TEXT,
    "category" VARCHAR(40),
    "color" VARCHAR(20),
    "status" "WeekmapStatus" NOT NULL DEFAULT 'PLANNED',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "weekmap_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "weekmap_boards_key_key" ON "weekmap_boards"("key");

-- CreateIndex
CREATE UNIQUE INDEX "weekmap_entries_board_id_year_week_number_scope_key" ON "weekmap_entries"("board_id", "year", "week_number", "scope");

-- AddForeignKey
ALTER TABLE "weekmap_entries" ADD CONSTRAINT "weekmap_entries_board_id_fkey" FOREIGN KEY ("board_id") REFERENCES "weekmap_boards"("id") ON DELETE CASCADE ON UPDATE CASCADE;

