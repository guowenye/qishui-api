async function authLogout(query, { client }) {
  return client.authLogout(query)
}

authLogout.methods = ['post']
authLogout.bodyOnly = true

module.exports = authLogout
