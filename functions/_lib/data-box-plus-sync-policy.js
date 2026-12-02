const text = (value) => String(value ?? "").trim();

export function isDataBoxPlusDatabaseOverloaded(error) {
  return [error?.message, error?.cause?.message].some((value) => /D1 DB is overloaded\./i.test(text(value)));
}

// Reuse only complete, unchanged envelopes. Incomplete attachments and a newly
// accepted delivery must pass through the normal import again.
export function canReuseSyncedMessage(existing, message) {
  if (!existing?.id) return false;
  if (!["Dostupná", "Stažená", "Text načtený"].includes(text(existing.attachment_status))) return false;
  if (message.hasAttachments && text(existing.attachment_status) === "Dostupná") return false;
  const envelope = {
    isds_message_id: message.isdsMessageId,
    direction: message.direction,
    sender_name: message.senderName,
    sender_box_id: message.senderBoxId,
    recipient_name: message.recipientName,
    recipient_box_id: message.recipientBoxId,
    subject: message.subject,
    delivered_at: message.deliveredAt,
    received_at: message.acceptedAt || message.deliveredAt
  };
  return Object.entries(envelope).every(([key, value]) => text(existing[key]) === text(value));
}

export const syncMessageKey = (id, direction) => `${text(direction)}:${text(id)}`;

export async function loadSyncMessageRows(db, mailboxId, messages) {
  const ids = [...new Set(messages.map((message) => text(message.isdsMessageId)).filter(Boolean))];
  const rows = new Map();
  // Keep below D1's per-statement bind limit, including the mailbox binding.
  for (let offset = 0; offset < ids.length; offset += 80) {
    const batch = ids.slice(offset, offset + 80);
    const result = await db.prepare(`
      SELECT id, isds_message_id, direction, sender_name, sender_box_id,
             recipient_name, recipient_box_id, subject, delivered_at,
             received_at, attachment_status
      FROM data_box_plus_messages
      WHERE mailbox_id = ? AND isds_message_id IN (${batch.map(() => "?").join(",")})
    `).bind(mailboxId, ...batch).all();
    for (const row of result.results || []) rows.set(syncMessageKey(row.isds_message_id, row.direction), row);
  }
  return rows;
}

// D1 overload is rejected before SQL executes. Wait beyond its ten-second
// resource window, then retry the same idempotent archive upsert once.
export async function retryDataBoxPlusArchiveWrite(operation, wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))) {
  try {
    return await operation();
  } catch (error) {
    if (!isDataBoxPlusDatabaseOverloaded(error)) throw error;
    await wait(11500);
    return operation();
  }
}

export function withDataBoxPlusSyncDatabaseRetry(db, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  // One shared retry budget for the entire mailbox, not for each message.
  let remaining = 2;
  const wrap = (statement, sql) => {
    const execute = async (method, args) => {
      for (;;) {
        try {
          return await statement[method](...args);
        } catch (error) {
          if (!isDataBoxPlusDatabaseOverloaded(error)) throw error;
          if (!remaining) {
            error.databaseDomain = statement.databaseDomain || "unknown";
            error.databaseOperation = String(sql).replace(/\s+/g," ").trim().slice(0,100);
            throw error;
          }
          remaining--;
          await wait(11500);
        }
      }
    };
    return {
      bind(...values) { return wrap(statement.bind(...values), sql); },
      first(...args) { return execute("first",args); },
      all(...args) { return execute("all",args); },
      run(...args) { return execute("run",args); },
      raw(...args) { return execute("raw",args); }
    };
  };
  return { prepare(sql) { return wrap(db.prepare(sql), sql); } };
}


