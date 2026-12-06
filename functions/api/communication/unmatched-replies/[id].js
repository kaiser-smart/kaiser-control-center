import { json } from "../../../_lib/auth.js";
import { communicationReviewError, getUnmatchedReply, readCommunicationReviewJson, requireCommunicationReviewUser, updateUnmatchedReply } from "../../../_lib/communication-review-store.js";

export async function onRequestGet({ request, env, params }) {
  try {
    await requireCommunicationReviewUser(env, request);
    return json(await getUnmatchedReply(env, params.id));
  } catch (error) { return communicationReviewError(error); }
}

export async function onRequestPatch({ request, env, params }) {
  try {
    await requireCommunicationReviewUser(env, request, true);
    const body = await readCommunicationReviewJson(request);
    return json(await updateUnmatchedReply(env, request, params.id, body));
  } catch (error) { return communicationReviewError(error); }
}
