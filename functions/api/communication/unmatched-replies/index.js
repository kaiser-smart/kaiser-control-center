import { json } from "../../../_lib/auth.js";
import { communicationReviewError, listUnmatchedReplies, requireCommunicationReviewUser } from "../../../_lib/communication-review-store.js";

export async function onRequestGet({ request, env }) {
  try {
    await requireCommunicationReviewUser(env, request);
    return json(await listUnmatchedReplies(env, new URL(request.url).searchParams));
  } catch (error) { return communicationReviewError(error); }
}
