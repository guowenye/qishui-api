const { importPlaylist } = require('../src/publicMetadata')
module.exports = (query, { client }) => importPlaylist(client, query, {})
