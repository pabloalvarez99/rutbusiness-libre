export function agentScopeKey(spaceId: string, assignmentId: string): string {
  if (!spaceId || !assignmentId) throw new Error("El espacio y la asignación son obligatorios");
  return `${spaceId}:${assignmentId}`;
}

export function valuesForAgent<T extends { spaceId: string; assignmentId: string }>(
  values: T[],
  spaceId: string,
  assignmentId: string,
): T[] {
  return values.filter((value) => value.spaceId === spaceId && value.assignmentId === assignmentId);
}
