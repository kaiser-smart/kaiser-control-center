// Labels are scoped to the verified installation contract. Raw reference IDs stay intact.
export function withVerifiedReferenceLabels(fields, rules = {}) {
  const result = {...fields};
  for (const [field, labels] of Object.entries(rules.verifiedReferenceLabels || {})) {
    const source = fields[field], caption = fields[field + '_Caption'];
    if (caption?.availability === 'forbidden' || !source || !['known','unverified'].includes(source.availability) || source.stale ||
        !Object.hasOwn(source, 'value') || !['number','string'].includes(typeof source.value) ||
        (caption && ['known','unverified'].includes(caption.availability) && caption.value != null && caption.value !== '')) continue;
    const label = Object.hasOwn(labels, String(source.value)) ? labels[String(source.value)] : null;
    if (typeof label !== 'string' || !label.trim()) continue;
    result[field + '_Caption'] = {label:source.label, section:source.section,
      disclosure:source.disclosure, availability:'known', stale:false,
      source:'verified_reference_lookup', valueObservedAt:source.valueObservedAt,
      lookupEvidence:rules.referenceLabelEvidence || null, value:label};
  }
  return result;
}
