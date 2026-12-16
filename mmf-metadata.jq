# Enforce the on-disk metadata boundary, including existing Step 1 files.
# Creator-ZIP asset routes on MMF-controlled hosts are kept (query included):
# they are the functional transfer route for those assets, and the file is
# local user data. Third-party URLs, encoded/nested credential patterns and
# session secrets are still redacted.
def scrub:
    if type == "string" then
        if (test("^https://www\\.myminifactory\\.com/download/[0-9]+\\?downloadfile=[^&#[:space:]]+$")
            or test("^https://www\\.myminifactory\\.com/download/[0-9]+\\?downloadfile=[^&#]+$")
            or (test("^https://[a-z0-9.-]+\\.myminifactory\\.com/[^[:space:]\"<>]*$")
                and (test("[?&](?:sig(?:nature)?|exp|token|x-amz-signature|access_token)(?:=|%)"; "i") | not)))
           and (test("https?%3a%2f%2f|https?://.*https?://|%3f(?:sig(?:nature)?|x-amz-signature|access_token)%3d"; "i") | not) then .
        else
            gsub("https?://(?:dlcc\\.myminifactory\\.com[^\\s\"<>]*|[^\\s\"<>]*\\?[^\\s\"<>]*)"; "[URL redacted]"; "i")
            | gsub("https?%3a%2f%2f[^\\s\"<>]*"; "[URL redacted]"; "i")
            | gsub("\\b(?:PHPSESSID|cf_clearance|authorization|x-publishable-api-key)\\s*[:=][^\r\n]*"; "[redacted]"; "i")
        end
    elif type == "object" then
        with_entries(select(.key | test("^(cookie|set[-_]?cookie|phpsessid|cf_clearance|authorization|proxy[-_]?authorization|x[-_]?publishable[-_]?api[-_]?key|medusa[-_]?(jwt|auth[-_]?token|publishable[-_]?key)|(access|refresh)[-_]?token|sig(nature)?)$"; "i") | not)
            | .key |= scrub)
    else . end;

.id as $id
| if ($id | tostring | test("^[0-9]+$")) and (.files.items | type == "array") then
    .files.items |= map(
        if (.filename | type == "string" and length > 0 and . == scrub and (test("https?://|https?%3a%2f%2f"; "i") | not)) and
           (.download_url | type == "string" and test("^https://dlcc\\.myminifactory\\.com/(?:[^?#]*/)?generated-zips/[^?#]+\\?[^#]+$") and test("[?&]exp=[^&#]+") and test("[?&]sig=[^&#]+")) then
            .download_url = ("https://www.myminifactory.com/download/" + ($id | tostring) + "?downloadfile=" + (.filename | @uri))
        else . end
    )
else . end
| walk(scrub)
