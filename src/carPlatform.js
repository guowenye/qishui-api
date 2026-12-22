const { randomInt } = require('node:crypto')

// Luna car 1.1.35, CommonParamsInterceptor in SDK 1.1.33.
// Only the registered host can supply device fields. Public search omits them.
const deviceFields = [
  'device_id', 'did', 'vehicle_id', 'vehicle_type', 'device_brand', 'device_type',
  'resolution', 'os_version', 'ac', 'iid', 'volume', 'battery', 'brightness',
  'charge', 'save_power', 'font_size', 'support_dolby_decode',
]

function carPlatformParams({ device, packageName = 'com.luna.music.car' } = {}) {
  const query = {
    aid: '765213', app_id: '765213', app_name: 'luna_music_car',
    version_code: '101035', version_name: '1.1.35', channel: 'byd',
    sdk_aid: '753999', caller_name: 'luna_open_sdk', luna_sdk_version_code: '101033',
    sdk_version_name: '1.1.33', sdk_channel: 'byd', device_platform: 'android',
    _timestamp: Math.floor(Date.now() / 1000), _nonce: randomInt(65535),
  }
  for (const key of deviceFields) {
    const value = device?.[key]
    if ((typeof value === 'string' && value.trim()) || Number.isFinite(value)) query[key] = String(value)
  }
  return {
    query,
    headers: {
      'User-Agent': packageName + '/1.1.33',
      'x-luna-teen-mode': '0', 'x-luna-is-background-req': '0', 'x-luna-background-type': '0',
    },
  }
}

module.exports = { carPlatformParams }
