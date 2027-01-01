/** Where this version's source code is: the AGPL (section 13) has anyone hosting a modified Scribe offer theirs, so a fork changes this one line. */
const SOURCE_URL = "https://github.com/jv699/Scribe";

/** A new tab: leaving the app forgets its keys. */
export function SourceLink({ className }: { className?: string }) {
  return (
    <a className={className} href={SOURCE_URL} target="_blank" rel="noreferrer">
      Source code
    </a>
  );
}
