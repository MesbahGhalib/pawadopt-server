const { ObjectId } = require("mongodb");

function workspaceMembership(identity) {
  if (!identity?.uid || !identity.emailVerified) return null;
  return { $or: [{ ownerUid: identity.uid }, { "staff.uid": identity.uid }] };
}

async function accessWorkspace(workspaces, workspaceId, identity, options) {
  const membership = workspaceMembership(identity);
  if (!membership || !ObjectId.isValid(workspaceId)) return null;
  return workspaces.findOne({ _id: new ObjectId(workspaceId), ...membership }, options);
}

async function canManageListing(workspaces, pet, identity, options) {
  if (!pet) return false;
  if (!pet.workspaceId) return pet.ownerEmail === identity.email;
  return Boolean(await accessWorkspace(workspaces, pet.workspaceId, identity, options));
}

module.exports = { workspaceMembership, accessWorkspace, canManageListing };
