-- Membership in the single demo room is granted by the operator.
table pindropMembers:
  account: principal
  label: text 1..128
  unique account
  immutable account
  read <- .account = viewer or viewer = 'service:pindrop-admin'
  insert <- viewer = 'service:pindrop-admin'
  update <- viewer = 'service:pindrop-admin'
  delete <- viewer = 'service:pindrop-admin'
  online only

table pindropPositions:
  owner: principal
  label: text 1..128
  latitudeE6: int -90000000..90000000
  longitudeE6: int -180000000..180000000
  origin: enum('device', 'preview')
  unique owner
  immutable owner
  cap 24
  read <- exists pindropMembers[account = viewer] and exists pindropMembers[account = .owner]
  insert <- .owner = viewer and exists pindropMembers[account = viewer]
  update <- .owner = viewer and exists pindropMembers[account = viewer]
  delete <- .owner = viewer
  ephemeral 20s

mutation pindropEnroll(account: principal, label: text 1..128):
  require viewer = 'service:pindrop-admin' else FORBIDDEN
  upsert pindropMembers[account = account] { label }

mutation pindropRemove(account: principal):
  require viewer = 'service:pindrop-admin' else FORBIDDEN
  delete pindropMembers[account = account]

query pindropIdentity():
  member = pindropMembers[account = viewer] ! else NOT_IN_ROOM
  return member { account, label }

query pindropDevices():
  require exists pindropMembers[account = viewer] else NOT_IN_ROOM
  return pindropPositions[origin = 'device'] first 24 by .id { owner, label, latitudeE6, longitudeE6, origin }

mutation pindropReport(latitudeE6: int -90000000..90000000, longitudeE6: int -180000000..180000000, origin: enum('device')):
  member = pindropMembers[account = viewer] ! else NOT_IN_ROOM
  upsert pindropPositions[owner = viewer] { label: member.label, latitudeE6, longitudeE6, origin }

invariant pindropPositions.read only exists pindropMembers[account = viewer]
invariant pindropPositions.update only .owner = viewer
