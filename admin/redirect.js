// Preserve OAuth/magic-link callbacks arriving at the former Notes URL.
const destination = new URL("/admin/", location.origin);
destination.search = location.search;
destination.searchParams.set("next", "/admin/notes/");
destination.hash = location.hash;
location.replace(destination.href);
