import { dataBoxDigestAttachmentResponse } from "../../../../_lib/data-box-digest-links.js";

export function onRequest(context) {
  return dataBoxDigestAttachmentResponse(context);
}
