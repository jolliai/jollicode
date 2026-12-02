-- DDL from the two v1 migrations after 20260922032558_jolli_credential.
-- Extracted from 20261110100530_jolli_group_chat_cache.ts and 20261130091403_local_admission.ts at ad2f6878.

CREATE TABLE `jolli_group_chat_cache` (
  `account_id` text NOT NULL,
  `chat_id` text NOT NULL,
  `course_id` text NOT NULL,
  `payload` text NOT NULL,
  `validated_at` integer NOT NULL,
  `accessed_at` integer NOT NULL,
  `confirmed` integer NOT NULL,
  `truncated` integer NOT NULL,
  CONSTRAINT `jolli_group_chat_cache_pk` PRIMARY KEY(`account_id`, `chat_id`)
);

CREATE TABLE `session_egress` (
  `session_id` text PRIMARY KEY,
  `first` integer,
  `seen` integer DEFAULT 0 NOT NULL,
  `closed` integer DEFAULT -1 NOT NULL,
  CONSTRAINT `fk_session_egress_session_id_session_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON DELETE CASCADE
);

CREATE TABLE `student_admission` (
  `seq` integer PRIMARY KEY AUTOINCREMENT,
  `message_id` text NOT NULL UNIQUE,
  `origin_id` text NOT NULL,
  CONSTRAINT `fk_student_admission_message_id_message_id_fk` FOREIGN KEY (`message_id`) REFERENCES `message`(`id`) ON DELETE CASCADE
);

ALTER TABLE `message` ADD `pending_command_event` text;

ALTER TABLE `message` ADD `student_admission` integer;
