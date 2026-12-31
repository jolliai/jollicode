import { Effect } from "effect"
import type { DatabaseMigration } from "./migration.js"

const schema: Omit<DatabaseMigration.Migration, "id"> = {
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`account_state\` (
          \`id\` integer PRIMARY KEY,
          \`active_account_id\` text,
          \`active_org_id\` text,
          CONSTRAINT \`fk_account_state_active_account_id_account_id_fk\` FOREIGN KEY (\`active_account_id\`) REFERENCES \`account\`(\`id\`) ON DELETE SET NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`account\` (
          \`id\` text PRIMARY KEY,
          \`email\` text NOT NULL,
          \`url\` text NOT NULL,
          \`access_token\` text NOT NULL,
          \`refresh_token\` text NOT NULL,
          \`token_expiry\` integer,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`control_account\` (
          \`email\` text NOT NULL,
          \`url\` text NOT NULL,
          \`access_token\` text NOT NULL,
          \`refresh_token\` text NOT NULL,
          \`token_expiry\` integer,
          \`active\` integer NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`control_account_pk\` PRIMARY KEY(\`email\`, \`url\`)
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`automation\` (
          \`id\` text PRIMARY KEY,
          \`project_id\` text NOT NULL,
          \`session_id\` text,
          \`directory\` text NOT NULL,
          \`name\` text NOT NULL,
          \`trigger\` text NOT NULL,
          \`tz\` text NOT NULL,
          \`action\` text NOT NULL,
          \`status\` text DEFAULT 'active' NOT NULL,
          \`next_due_at\` integer,
          \`expires_at\` integer,
          \`run_count\` integer DEFAULT 0 NOT NULL,
          \`failures\` integer DEFAULT 0 NOT NULL,
          \`last_run_at\` integer,
          \`last_message_id\` text,
          \`last_outcome\` text,
          \`last_output\` text,
          \`retry_at\` integer,
          \`state\` text,
          \`event_position\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`credential\` (
          \`id\` text PRIMARY KEY,
          \`integration_id\` text,
          \`label\` text NOT NULL,
          \`value\` text NOT NULL,
          \`connector_id\` text,
          \`method_id\` text,
          \`active\` integer,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`event_sequence\` (
          \`aggregate_id\` text PRIMARY KEY,
          \`seq\` integer NOT NULL,
          \`owner_id\` text
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`event\` (
          \`id\` text PRIMARY KEY,
          \`aggregate_id\` text NOT NULL,
          \`seq\` integer NOT NULL,
          \`created\` integer DEFAULT 0 NOT NULL,
          \`type\` text NOT NULL,
          \`data\` text NOT NULL,
          CONSTRAINT \`fk_event_aggregate_id_event_sequence_aggregate_id_fk\` FOREIGN KEY (\`aggregate_id\`) REFERENCES \`event_sequence\`(\`aggregate_id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`job\` (
          \`notification_id\` text PRIMARY KEY,
          \`id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`child_session_id\` text,
          \`kind\` text NOT NULL,
          \`title\` text,
          \`status\` text NOT NULL,
          \`output\` text,
          \`error\` text,
          \`recovery\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`kv\` (
          \`key\` text PRIMARY KEY,
          \`value\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`machine\` (
          \`id\` text PRIMARY KEY,
          \`key\` text,
          \`time_created\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`permission\` (
          \`id\` text PRIMARY KEY,
          \`project_id\` text NOT NULL,
          \`action\` text NOT NULL,
          \`resource\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`fk_permission_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_credential_state\` (
          \`id\` integer PRIMARY KEY,
          \`active_credential_id\` text,
          CONSTRAINT \`fk_jolli_credential_state_active_credential_id_jolli_credential_id_fk\` FOREIGN KEY (\`active_credential_id\`) REFERENCES \`jolli_credential\`(\`id\`) ON DELETE SET NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_credential\` (
          \`id\` text PRIMARY KEY,
          \`subject\` text,
          \`email\` text,
          \`base_url\` text,
          \`access_token\` text NOT NULL,
          \`refresh_token\` text,
          \`token_expiry\` integer,
          \`cache_key\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_group_chat_cache\` (
          \`account_id\` text NOT NULL,
          \`chat_id\` text NOT NULL,
          \`course_id\` text NOT NULL,
          \`payload\` text NOT NULL,
          \`validated_at\` integer NOT NULL,
          \`accessed_at\` integer NOT NULL,
          \`confirmed\` integer NOT NULL,
          \`truncated\` integer NOT NULL,
          CONSTRAINT \`jolli_group_chat_cache_pk\` PRIMARY KEY(\`account_id\`, \`chat_id\`)
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_revert_ack\` (
          \`session_id\` text NOT NULL,
          \`revision\` text NOT NULL,
          CONSTRAINT \`jolli_revert_ack_pk\` PRIMARY KEY(\`session_id\`, \`revision\`),
          CONSTRAINT \`fk_jolli_revert_ack_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_revert_pending\` (
          \`session_id\` text NOT NULL,
          \`revision\` text NOT NULL,
          \`seq\` integer NOT NULL,
          \`anchors\` text NOT NULL,
          CONSTRAINT \`jolli_revert_pending_pk\` PRIMARY KEY(\`session_id\`, \`revision\`),
          CONSTRAINT \`fk_jolli_revert_pending_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_revert_staged\` (
          \`session_id\` text PRIMARY KEY,
          \`boundary\` text NOT NULL,
          \`anchors\` text NOT NULL,
          CONSTRAINT \`fk_jolli_revert_staged_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_session_egress\` (
          \`session_id\` text PRIMARY KEY,
          \`first\` integer NOT NULL,
          \`seen\` integer DEFAULT 0 NOT NULL,
          \`closed\` integer DEFAULT 0 NOT NULL,
          CONSTRAINT \`fk_jolli_session_egress_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_session_prompt\` (
          \`session_id\` text NOT NULL,
          \`message_id\` text NOT NULL,
          \`attempt_id\` text NOT NULL,
          \`hash\` text NOT NULL,
          \`confirmed\` integer DEFAULT false NOT NULL,
          \`incomplete\` integer DEFAULT false NOT NULL,
          CONSTRAINT \`jolli_session_prompt_pk\` PRIMARY KEY(\`message_id\`, \`attempt_id\`, \`hash\`),
          CONSTRAINT \`fk_jolli_session_prompt_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_session_reverted\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`evidence\` text NOT NULL,
          CONSTRAINT \`fk_jolli_session_reverted_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_session_tracked\` (
          \`session_id\` text PRIMARY KEY,
          CONSTRAINT \`fk_jolli_session_tracked_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_tool_activity_event\` (
          \`id\` integer PRIMARY KEY AUTOINCREMENT,
          \`account\` text NOT NULL,
          \`scope\` text NOT NULL,
          \`org_tenant\` text,
          \`org_slug\` text,
          \`session_id\` text NOT NULL,
          \`execution_id\` text NOT NULL UNIQUE,
          \`since\` text NOT NULL,
          \`ended_at\` integer NOT NULL,
          \`bytes\` integer NOT NULL,
          \`payload\` text NOT NULL,
          \`claimed_until\` integer DEFAULT 0 NOT NULL,
          \`clock_boot\` text,
          \`clock_base\` integer
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_tool_activity_scope\` (
          \`account\` text NOT NULL,
          \`scope\` text NOT NULL,
          \`enabled\` integer DEFAULT false NOT NULL,
          \`since\` text,
          \`confirmed_at\` integer,
          \`notice_version\` integer,
          \`dropped\` integer DEFAULT 0 NOT NULL,
          \`dropped_claimed\` integer DEFAULT 0 NOT NULL,
          \`dropped_claimed_until\` integer DEFAULT 0 NOT NULL,
          CONSTRAINT \`jolli_tool_activity_scope_pk\` PRIMARY KEY(\`account\`, \`scope\`)
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_tool_activity_session\` (
          \`session_id\` text PRIMARY KEY,
          \`known_at\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`project_directory\` (
          \`project_id\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`type\` text,
          \`strategy\` text,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`project_directory_pk\` PRIMARY KEY(\`project_id\`, \`directory\`),
          CONSTRAINT \`fk_project_directory_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`project\` (
          \`id\` text PRIMARY KEY,
          \`worktree\` text NOT NULL,
          \`vcs\` text,
          \`name\` text,
          \`icon_url\` text,
          \`icon_url_override\` text,
          \`icon_color\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          \`time_initialized\` integer,
          \`time_active\` integer DEFAULT 0 NOT NULL,
          \`time_archived\` integer,
          \`sandboxes\` text NOT NULL,
          \`commands\` text
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`project_trust\` (
          \`root\` text NOT NULL,
          \`fingerprint\` text NOT NULL,
          \`decision\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`project_trust_pk\` PRIMARY KEY(\`root\`, \`fingerprint\`)
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`blob_ref\` (
          \`session_id\` text NOT NULL,
          \`message_id\` text NOT NULL,
          \`hash\` text NOT NULL,
          \`seq\` integer NOT NULL,
          CONSTRAINT \`blob_ref_pk\` PRIMARY KEY(\`session_id\`, \`message_id\`, \`hash\`),
          CONSTRAINT \`fk_blob_ref_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_blob_ref_hash_blob_hash_fk\` FOREIGN KEY (\`hash\`) REFERENCES \`blob\`(\`hash\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`blob\` (
          \`hash\` text PRIMARY KEY,
          \`mime\` text NOT NULL,
          \`bytes\` integer NOT NULL,
          \`width\` integer,
          \`height\` integer,
          \`data\` blob NOT NULL,
          \`time_created\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`instruction_blob\` (
          \`hash\` text PRIMARY KEY,
          \`value\` text
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`instruction_entry\` (
          \`session_id\` text NOT NULL,
          \`key\` text NOT NULL,
          \`value\` text,
          \`removed\` integer DEFAULT false NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`instruction_entry_pk\` PRIMARY KEY(\`session_id\`, \`key\`),
          CONSTRAINT \`fk_instruction_entry_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`instruction_state\` (
          \`session_id\` text PRIMARY KEY,
          \`epoch_start\` integer NOT NULL,
          \`through_seq\` integer NOT NULL,
          \`initial_values\` text NOT NULL,
          \`current_values\` text NOT NULL,
          CONSTRAINT \`fk_instruction_state_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_admission\` (
          \`sequence\` integer PRIMARY KEY AUTOINCREMENT,
          \`message_id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`origin\` text NOT NULL,
          \`delegation\` text,
          \`report\` text,
          \`command\` text
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_command\` (
          \`message_id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`name\` text NOT NULL,
          \`admission_seq\` integer,
          \`dispatched\` integer DEFAULT false NOT NULL,
          \`completed_message_id\` text,
          \`abandoned\` integer DEFAULT false NOT NULL,
          CONSTRAINT \`fk_session_command_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_command_admission_seq_session_admission_sequence_fk\` FOREIGN KEY (\`admission_seq\`) REFERENCES \`session_admission\`(\`sequence\`)
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_inbox\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`type\` text NOT NULL,
          \`payload\` text NOT NULL,
          \`delivery\` text NOT NULL,
          \`enqueued_seq\` integer NOT NULL,
          \`admission_seq\` integer,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`fk_session_inbox_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_inbox_admission_seq_session_admission_sequence_fk\` FOREIGN KEY (\`admission_seq\`) REFERENCES \`session_admission\`(\`sequence\`)
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_message\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`type\` text NOT NULL,
          \`seq\` integer NOT NULL,
          \`admission_seq\` integer,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          \`data\` text NOT NULL,
          CONSTRAINT \`fk_session_message_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_message_admission_seq_session_admission_sequence_fk\` FOREIGN KEY (\`admission_seq\`) REFERENCES \`session_admission\`(\`sequence\`)
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_part\` (
          \`message_id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`ordinal\` integer NOT NULL,
          \`type\` text NOT NULL,
          \`call_id\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          \`data\` text NOT NULL,
          CONSTRAINT \`session_part_pk\` PRIMARY KEY(\`message_id\`, \`ordinal\`),
          CONSTRAINT \`fk_session_part_message_id_session_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_part_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_v2\` (
          \`id\` text PRIMARY KEY,
          \`project_id\` text NOT NULL,
          \`workspace_id\` text,
          \`parent_id\` text,
          \`fork_session_id\` text,
          \`source_session_id\` text,
          \`fork_boundary\` text,
          \`fork_message_prefix\` text,
          \`slug\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`path\` text,
          \`title\` text,
          \`version\` text NOT NULL,
          \`share_url\` text,
          \`summary_additions\` integer,
          \`summary_deletions\` integer,
          \`summary_files\` integer,
          \`summary_diffs\` text,
          \`metadata\` text,
          \`cost\` real DEFAULT 0 NOT NULL,
          \`tokens_input\` integer DEFAULT 0 NOT NULL,
          \`tokens_output\` integer DEFAULT 0 NOT NULL,
          \`tokens_reasoning\` integer DEFAULT 0 NOT NULL,
          \`tokens_cache_read\` integer DEFAULT 0 NOT NULL,
          \`tokens_cache_write\` integer DEFAULT 0 NOT NULL,
          \`revert\` text,
          \`permission\` text,
          \`agent\` text,
          \`model\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          \`time_busy\` integer,
          \`time_idle\` integer,
          \`time_viewed\` integer,
          \`idle_outcome\` text,
          \`time_compacting\` integer,
          \`time_archived\` integer,
          \`time_suspended\` integer,
          \`resume_attempts\` integer DEFAULT 0 NOT NULL,
          CONSTRAINT \`fk_session_v2_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_v2_source_session_id_session_v2_id_fk\` FOREIGN KEY (\`source_session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE SET NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_tool_feedback\` (
          \`message_id\` text NOT NULL,
          \`call_id\` text NOT NULL,
          \`proof\` text NOT NULL,
          CONSTRAINT \`session_tool_feedback_pk\` PRIMARY KEY(\`message_id\`, \`call_id\`),
          CONSTRAINT \`fk_session_tool_feedback_message_id_session_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`space\` (
          \`space\` text NOT NULL,
          \`key\` text NOT NULL,
          \`value\` text,
          \`revision\` integer NOT NULL,
          CONSTRAINT \`space_pk\` PRIMARY KEY(\`space\`, \`key\`)
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`workspace\` (
          \`id\` text PRIMARY KEY,
          \`provider\` text NOT NULL,
          \`binding\` text,
          \`created_at\` integer NOT NULL,
          \`last_used_at\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`worktree\` (
          \`project_id\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`strategy\` text,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`worktree_pk\` PRIMARY KEY(\`project_id\`, \`directory\`),
          CONSTRAINT \`fk_worktree_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`CREATE INDEX \`automation_project_idx\` ON \`automation\` (\`project_id\`);`)
      yield* tx.run(`CREATE INDEX \`automation_session_idx\` ON \`automation\` (\`session_id\`);`)
      yield* tx.run(
        `CREATE INDEX \`automation_active_idx\` ON \`automation\` (\`next_due_at\`) WHERE "automation"."status" = 'active';`,
      )
      yield* tx.run(`CREATE UNIQUE INDEX \`event_aggregate_seq_idx\` ON \`event\` (\`aggregate_id\`,\`seq\`);`)
      yield* tx.run(`CREATE INDEX \`event_aggregate_type_seq_idx\` ON \`event\` (\`aggregate_id\`,\`type\`,\`seq\`);`)
      yield* tx.run(`CREATE INDEX \`job_session_idx\` ON \`job\` (\`session_id\`);`)
      yield* tx.run(`CREATE INDEX \`job_child_session_idx\` ON \`job\` (\`child_session_id\`);`)
      yield* tx.run(`CREATE INDEX \`job_id_idx\` ON \`job\` (\`id\`);`)
      yield* tx.run(`CREATE UNIQUE INDEX \`machine_key_idx\` ON \`machine\` (\`key\`);`)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`permission_project_action_resource_idx\` ON \`permission\` (\`project_id\`,\`action\`,\`resource\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`jolli_session_prompt_session_message_idx\` ON \`jolli_session_prompt\` (\`session_id\`,\`message_id\`,\`confirmed\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`jolli_session_reverted_session_idx\` ON \`jolli_session_reverted\` (\`session_id\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`jolli_tool_activity_event_account_scope_idx\` ON \`jolli_tool_activity_event\` (\`account\`,\`scope\`,\`id\`);`,
      )
      yield* tx.run(`CREATE INDEX \`blob_ref_hash_idx\` ON \`blob_ref\` (\`hash\`);`)
      yield* tx.run(`CREATE INDEX \`blob_ref_session_seq_idx\` ON \`blob_ref\` (\`session_id\`,\`seq\`);`)
      yield* tx.run(
        `CREATE INDEX \`session_admission_message_session_idx\` ON \`session_admission\` (\`message_id\`,\`session_id\`);`,
      )
      yield* tx.run(`CREATE INDEX \`session_command_session_idx\` ON \`session_command\` (\`session_id\`);`)
      yield* tx.run(
        `CREATE INDEX \`session_inbox_session_delivery_seq_idx\` ON \`session_inbox\` (\`session_id\`,\`delivery\`,\`enqueued_seq\`);`,
      )
      yield* tx.run(
        `CREATE UNIQUE INDEX \`session_inbox_session_enqueued_seq_idx\` ON \`session_inbox\` (\`session_id\`,\`enqueued_seq\`);`,
      )
      yield* tx.run(
        `CREATE UNIQUE INDEX \`session_message_session_seq_idx\` ON \`session_message\` (\`session_id\`,\`seq\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_message_session_type_seq_idx\` ON \`session_message\` (\`session_id\`,\`type\`,\`seq\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_message_session_time_created_id_idx\` ON \`session_message\` (\`session_id\`,\`time_created\`,\`id\`);`,
      )
      yield* tx.run(`CREATE INDEX \`session_message_time_created_idx\` ON \`session_message\` (\`time_created\`);`)
      yield* tx.run(
        `CREATE INDEX \`session_part_session_message_idx\` ON \`session_part\` (\`session_id\`,\`message_id\`,\`ordinal\`);`,
      )
      yield* tx.run(`CREATE INDEX \`session_v2_project_idx\` ON \`session_v2\` (\`project_id\`);`)
      yield* tx.run(`CREATE INDEX \`session_v2_workspace_idx\` ON \`session_v2\` (\`workspace_id\`);`)
      yield* tx.run(`CREATE INDEX \`session_v2_parent_idx\` ON \`session_v2\` (\`parent_id\`);`)
      yield* tx.run(`CREATE INDEX \`session_v2_source_idx\` ON \`session_v2\` (\`source_session_id\`);`)
      yield* tx.run(
        `CREATE INDEX \`session_v2_time_suspended_idx\` ON \`session_v2\` (\`time_suspended\`) WHERE "session_v2"."time_suspended" is not null;`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_v2_jolli_course_idx\` ON \`session_v2\` (json_extract("metadata", '$.jolli.courseId'),\`time_updated\`,\`id\`) WHERE "session_v2"."parent_id" is null and json_extract("session_v2"."metadata", '$.jolli.courseId') is not null;`,
      )
      yield* tx.run(`CREATE INDEX \`space_revision_idx\` ON \`space\` (\`space\`,\`revision\`);`)
      yield* tx.run(
        `CREATE INDEX \`space_live_idx\` ON \`space\` (\`space\`,\`revision\`) WHERE "space"."value" is not null;`,
      )
      yield* tx.run(
        `CREATE INDEX \`space_tombstone_idx\` ON \`space\` (\`space\`,\`revision\`,\`value\`) WHERE "space"."value" is null;`,
      )
    })
  },
}

export default schema
