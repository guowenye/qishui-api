const { homeFeed } = require('../src/openHome')

module.exports = async (query) => homeFeed({
  count: query.count === undefined ? 30 : Number(query.count),
  first: query.first === undefined ? true : ['1', 'true', 'yes'].includes(String(query.first).toLowerCase()),
})

module.exports.methods = ['get', 'post']
module.exports.route = '/open/home'
