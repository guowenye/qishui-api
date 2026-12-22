const { capabilities } = require('../src/capabilities')

async function apiCapabilities(_query, { client } = {}) {
  const rows = client?.carAuth ? capabilities.map(item => {
    if (!item.route.startsWith('/auth/')) return item
    return { ...item, app_context: true, raw: false, description: '车机版' + item.description }
  }) : capabilities
  return {
    count: rows.length,
    capabilities: rows,
  }
}

apiCapabilities.methods = ['get']
apiCapabilities.route = '/api/capabilities'

module.exports = apiCapabilities
