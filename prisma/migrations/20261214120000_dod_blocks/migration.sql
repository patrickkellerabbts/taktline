-- DoD-Bausteine: Vorlagen für die Definition of Done einer Story,
-- z.B. [{"text": "Review im Merge Request", "auto": "mr-merged"}].
ALTER TABLE "Project" ADD COLUMN "dodBlocks" JSONB NOT NULL DEFAULT '[]';
