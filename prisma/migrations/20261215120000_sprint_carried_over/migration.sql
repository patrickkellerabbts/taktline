-- Unerledigte Aufgaben beim Abschluss eines Sprints, damit Burndown und Review
-- den geplanten Umfang kennen. NULL = nicht festgehalten.
ALTER TABLE "Sprint" ADD COLUMN "carriedOver" JSONB;
