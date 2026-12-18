/** the OAuth client id, in `cfw_meta` not KV (an operator-writable id is a phishing surface) */
export const CF_OAUTH_CLIENT_ID_KEY = 'cf_oauth_client_id';
/** the Cloudflare OAuth login in flight */
export const CF_OAUTH_PENDING_KEY = 'cf_oauth_pending';
/** the Cloudflare OAuth token */
export const CF_OAUTH_TOKEN_KEY = 'cf_oauth_token';
/** the Cloudflare account the OAuth token belongs to */
export const CF_OAUTH_ACCOUNT_KEY = 'cf_oauth_account';
/** the zone mail is sent from */
export const MAIL_ZONE_KEY = 'mail_sending_zone';

/** the onboarded sending domain, compared against a message's From; empty when none */
export const MAIL_SENDING_DOMAIN_KEY = 'mail_sending_domain';
/** the site's own `smtp.settings`, mapped to transport vars; the alarm reads it, see `mailEnv()` */
export const SITE_SMTP_KEY = 'site_smtp_settings';
/** how many accepted messages the drain could not send, and the last reason */
export const MAIL_FAILURES_KEY = 'mail_failures';
/** Tier B's OIDC provider issuer */
export const OIDC_ISSUER_KEY = 'oidc_issuer';
/** Tier B's OIDC client id */
export const OIDC_CLIENT_ID_KEY = 'oidc_client_id';
/** the OIDC login in flight */
export const OIDC_PENDING_KEY = 'oidc_pending';
/** the single-use OIDC claims ticket */
export const OIDC_TICKET_KEY = 'oidc_ticket';

/** the key holding which site this object is; see {@link SitePhpDurableObject.siteName} */
export const SITE_NAME_KEY = 'site_name';

/** set once this site is listed in the deployment document */
export const DEPLOYMENT_RECORDED_KEY = 'deployment_recorded';

/** where a site records how far it has reconciled with the pack that ships today */
export const RECONCILE_KEY = 'reconcile_state';

/** the pack generation of the heap image; see {@link SitePhpDurableObject.snapshotStep} */
export const HEAP_IMAGE_KEY = 'heap_image_gen';

/** the stepped operation the alarm is carrying, as JSON */
export const OPS_JOB_KEY = 'ops_job';

/** the stored plan and cursor of a module enable that runs a step at a time */
export const STEP_JOB_KEY = 'step_job';

/** the keyed owner hash and start time of a refused render built as a stepped job; see `render-job.ts` */
export const RENDER_JOB_KEY = 'render_job';

/** the sealed site secret a render job's owner hash is keyed with */
export const RENDER_KEY_SECRET_KEY = 'render_job_secret';

/** the serve-path paged rerun in flight and the paths a killed one blocked, as JSON; see `rerunPagedAfterRefusal` */
export const RERUN_MARKS_KEY = 'rerun_marks';

/** how the last container rebuild or flush ended, as JSON; an automatic start is skipped after a failure */
export const REBUILD_LAST_KEY = 'rebuild_last';

/** how many rebuild jobs in a row finished with the container still missing; cleared by the owner's abandon */
export const REBUILD_STREAK_KEY = 'rebuild_streak';

/** when the compiled container was last dropped and when the current burst of drops began, as JSON */
export const CONTAINER_DROP_KEY = 'container_drop';

/** the tag set an invocation has invalidated and not yet purged; see {@link notePendingTags} */
export const PENDING_TAGS_KEY = 'pending_tags';

/** when the declared outbound warm last queued anything; see {@link queueDeclaredFetches} */
export const DECLARED_WARMED_KEY = 'declared_warmed';

/** paths a render proved cannot be stored; see {@link SitePhpDurableObject.noteStorable} */
export const UNSTORABLE_KEY = 'unstorable_paths';
/** how many times the heap image producer has tried the current generation */
export const HEAP_IMAGE_ATTEMPTS_KEY = 'heap_image_attempts';
/** `<snapshot id> <cold|hot>`: the shape of the stored image; see {@link imageShape} */
export const HEAP_IMAGE_SHAPE_KEY = 'heap_image_shape';
/** `<generation> <refusals|done>`: the hot capture's state; see `captureHotImage` */
export const HEAP_HOT_KEY = 'heap_hot_gen';
/** the discovered cron hooks and the module set they were discovered against */
export const CRON_HOOKS_KEY = 'cron_hooks';
/** the contention history autoscaling decides from; see `src/ops/replica/demand.ts` */
export const DEMAND_WINDOWS_KEY = 'demand_windows';
/** the high-water mark of lane numbers copied so far */
export const LANES_PROVISIONED_KEY = 'lanes_provisioned';
/** bumped whenever the pool changes; see `LANES_EPOCH_HEADER` */
export const LANES_EPOCH_KEY = 'lanes_epoch';

/** the render count the thermal predictor reads after a hibernation; `<startedAt>:<renders>` */
export const RENDER_WINDOW_KEY = 'render_window';
/** the lane a provisioning step is currently copying */
export const LANE_IN_FLIGHT_KEY = 'lane_in_flight';
/** where the autoscaler resumes its walk over the lanes */
export const LANE_CURSOR_KEY = 'lane_cursor';
/**
 * Lane numbers that withdrew and are asking to be copied again, comma separated.
 *
 * `lanes_provisioned` is a high-water mark, so a withdrawn lane is unreachable from the primary
 * without this queue. A lane enqueues itself; nothing polls (a poll is a DO request per lane).
 */
export const LANE_REPAIR_KEY = 'lane_repair';
/** how many times this lane asked to be readmitted (backoff counter and waiting flag) */
export const READMIT_ASKS_KEY = 'readmit_asks';

/** the authoritative commit sequence a replica fences on; see `advanceCommit()` */
export const COMMIT_SEQ_KEY = 'commit_seq';

/** the generation a restore in progress is copying; empty when none is */
export const RESTORE_GENERATION_KEY = 'restore_generation';

/** the tables a restore in progress promised, and the ones it has delivered */
export const RESTORE_EXPECT_KEY = 'restore_expect';
/** the tables a restore in progress has delivered */
export const RESTORE_SEEN_KEY = 'restore_seen';
