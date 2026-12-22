async function authRefresh(query, { client }) {
  return client.authRefresh(query)
}

authRefresh.methods = ['post']
authRefresh.bodyOnly = true

module.exports = authRefresh
