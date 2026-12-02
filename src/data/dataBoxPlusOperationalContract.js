export const DATA_BOX_PLUS_OPERATIONAL_CONTRACT = Object.freeze({
  id: "data-box-plus",
  sourceOfTruth: "DATA_BOX_PLUS_MANTRA",
  route: "/datove-schranky-plus",
  mode: "production",
  mailboxCount: null,
  mailboxScope: "all-current-and-future-company-mailboxes",
  storage: Object.freeze({
    operationalDatabase: "DB_MESSAGES",
    mailboxDatabase: "DB_CORE",
    syncAuditDatabase: "DB_AUDIT",
    attachmentBucket: "SMART_ODPADY_DOCUMENTS",
    signedMessageArchive: "immutable-zfo-in-r2-with-sha256",
    signedDeliveryArchive: "immutable-zfo-in-r2-with-sha256",
    archiveCheckpointStore: "DB_ARCHIVE",
    credentialStore: "encrypted-dsp-vault-or-cloudflare-secrets",
    browserStorageAllowed: false
  }),
  sync: Object.freeze({
    intervalMinutes: 30,
    schedule: "*/30 * * * *",
    runner: "cloudflare-worker",
    requiresOpenBrowser: false,
    auditRequired: true,
    lastRunRequired: true
  }),
  archive: Object.freeze({
    owner: "KSO",
    fullHistoryBackfill: true,
    resumable: true,
    batchIntervalMinutes: 5,
    newMailboxAutoEnrollment: true,
    appliesToAllCurrentAndFutureMailboxes: true,
    paidDataVaultCancellationAutomatic: false,
    completenessRequiredBeforeCancellation: true
  }),
  messageDirections: Object.freeze({
    received: Object.freeze({
      aiProcessing: true,
      workflowActions: true,
      automationMatching: true
    }),
    sent: Object.freeze({
      historyOnly: true,
      aiProcessing: false,
      workflowActions: false,
      automationMatching: false
    })
  }),
  externalSending: Object.freeze({
    emailAutomatic: false,
    dataBoxReplyAutomatic: false,
    newDataBoxMessageAutomatic: false,
    physicalConfirmationRequired: true,
    recipientReviewRequired: true,
    subjectReviewRequired: true,
    attachmentReviewRequired: true,
    idempotencyRequired: true,
    auditRequired: true
  }),
  dailyDigest: Object.freeze({
    authorizedBy: "Radim",
    authorizedOn: "2026-12-02",
    scope: "single-informational-aggregate-of-received-messages",
    runtimeEnabledByDefault: false,
    runtimeEnabledEnv: "DATA_BOX_DAILY_DIGEST_ENABLED",
    recipientsSource: "server-configuration-only",
    fromEmail: "sarlota@kaiserservis.cz",
    fromName: "Šarlota Kaiser",
    timezone: "Europe/Prague",
    localTime: "09:00",
    weekdays: Object.freeze([1, 2, 3, 4, 5]),
    period: "previous-calendar-day; Monday includes Friday through Sunday",
    mailboxScope: "all-current-and-future-company-mailboxes",
    receivedOnly: true,
    singleEmailForAllRecipients: true,
    noMessageStateChanges: true,
    perMessageRevocableLinks: true,
    linkDefaultTtlDays: 30,
    privateAttachmentStorage: true,
    idempotencyRequired: true,
    auditRequired: true,
    uncertainSendBlocksAutomaticRetry: true,
    providerAcceptanceIsNotDeliveryConfirmation: true
  }),
  automation: Object.freeze({
    cloudRunner: true,
    emailMode: "prepare-for-manual-confirmation",
    replyMode: "prepare-for-manual-confirmation",
    archiveMode: "manual-unless-explicit-informational-allowlist",
    sentMessagesExcluded: true
  }),
  credentials: Object.freeze({
    managePermission: "data-box-plus:manage",
    encryptedAtRest: true,
    frontendMayReadPassword: false,
    apiMayReturnPassword: false,
    auditChanges: true
  }),
  ui: Object.freeze({
    replyActionAlwaysVisible: true,
    replyAttachmentUploadRequired: true,
    replyAttachmentPreviewRequired: true,
    replyUsesPersistentDraft: true,
    detailDesktop: "right-panel",
    detailMobile: "full-screen",
    pdfPreviewButtonRequired: true,
    technicalDataHiddenByDefault: true
  })
});

