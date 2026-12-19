export function orderedNotes(vault) {
  const positions = new Map(
    (vault.noteOrder || []).map((id, index) => [id, index])
  );
  return [...vault.notes].sort((a, b) => {
    const first = positions.get(a.id);
    const second = positions.get(b.id);
    if (first === undefined && second === undefined)
      return b.updatedAt.localeCompare(a.updatedAt);
    if (first === undefined) return -1;
    if (second === undefined) return 1;
    return first - second;
  });
}

export function moveInOrder(ids, id, direction, visibleIds = ids) {
  const index = visibleIds.indexOf(id);
  const neighbor = index + direction;
  if (index < 0 || neighbor < 0 || neighbor >= visibleIds.length) return false;
  const from = ids.indexOf(id);
  const to = ids.indexOf(visibleIds[neighbor]);
  if (from < 0 || to < 0)
    throw new Error("The item order changed. Try moving it again.");
  [ids[from], ids[to]] = [ids[to], ids[from]];
  return true;
}

export function insertInOrder(ids, id, targetId, after, visibleIds = ids) {
  if (id === targetId) return false;
  if (!visibleIds.includes(id) || !visibleIds.includes(targetId))
    throw new Error("The item order changed. Try moving it again.");
  const reordered = visibleIds.filter((item) => item !== id);
  reordered.splice(reordered.indexOf(targetId) + (after ? 1 : 0), 0, id);
  const visible = new Set(visibleIds);
  if (
    visible.size !== visibleIds.length ||
    ids.filter((item) => visible.has(item)).length !== visibleIds.length
  )
    throw new Error("The item order changed. Try moving it again.");
  let index = 0;
  const result = ids.map((item) =>
    visible.has(item) ? reordered[index++] : item
  );
  if (result.every((item, position) => item === ids[position])) return false;
  ids.splice(0, ids.length, ...result);
  return true;
}
