/**
 * Serialize a value for the body of a `<script type="application/ld+json">`.
 *
 * `JSON.stringify` leaves `<` untouched, so untrusted text such as
 * `</script>` would end the script tag early and let markup break out.
 * Escaping `<`, `>`, `&`, U+2028 and U+2029 as JSON unicode escapes keeps the
 * output valid JSON that parses back to the same value.
 */
export function serializeJsonLd(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) return "null";
  return json
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
