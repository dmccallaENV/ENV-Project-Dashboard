"""Turn the GitHub (Supabase) index.html back into the claude.ai dashboard page.
usage: python3 tools/to_claude.py index.html tools/claude_backup_button.html claude.html
Then publish claude.html as the claude.ai dashboard (Claude does this when asked to sync)."""
import sys, re
s = open(sys.argv[1], encoding='utf8').read(); snip = open(sys.argv[2], encoding='utf8').read()
m = re.search(r'</style>\n<title>ENV Project Dashboard</title>\n<meta name="robots" content="noindex">\n</head><body>\n<!-- Supabase version:[^\n]*-->\n<script src="config.js"></script>\n<script src="[^"]*supabase-js[^"]*"></script>\n<script src="env-supabase.js"></script>\n', s)
assert m, 'Supabase head not found'
s = s[:m.start()] + '</style></head><body>\n<title>ENV Project Dashboard</title>\n<meta name="claude:viewport-fit-sides" content="cover">\n' + s[m.end():]
s = s.replace('<meta charset="utf-8">', '<meta charset=utf8>', 1)
for a, b in [('Downloads aren’t available in this view. Open the page on claude.ai.','Downloads aren’t available right now. Reload the page and try again.'),
             ('Claude can’t read PDFs on this page right now. Allow it in the page’s permissions, then click Read fees.','Reading fees with Claude isn’t turned on for this site. An admin can turn it on (see the README), then click Read fees.')]:
    assert s.count(b) == 1, b
    s = s.replace(b, a)
# the two "Reload the page to try again." messages map back to two different claude.ai texts: restore by context
s = s.replace("Reload the page to try again.", "\x00R\x00")
parts = s.split("\x00R\x00")
assert len(parts) == 3, len(parts)-1
s = parts[0] + 'Open this page on claude.ai to fill in your timesheet.' + parts[1] + 'Open this page on claude.ai to see and edit it.' + parts[2]
end = '</body></html>'
assert s.rstrip().endswith(end)
i = s.rstrip().rfind(end)
s = s[:i] + snip + '\n' + end
open(sys.argv[3], 'w', encoding='utf8').write(s)
