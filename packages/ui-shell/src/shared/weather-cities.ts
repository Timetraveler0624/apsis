/**
 * Curated offline weather city catalog with coarse 2-decimal-place coordinates (~1 km precision).
 * Shared between the host weather service (zero external geocode for curated cities) and the
 * client settings / window-environment reference-city picker.
 */

export interface CuratedWeatherCity {
  readonly id: string
  readonly zh: string
  readonly en: string
  readonly region: string
  readonly lat: number
  readonly lon: number
  readonly aliases?: readonly string[]
}

const COMBINING_MARKS_RE = /[\u0300-\u036f]/g
const MULTI_SPACE_RE = /\s+/g

function normalizeText(raw: string): string {
  let s = raw.trim()
  if (!s) return ''
  if (s.length > 1 && s.endsWith('市')) {
    s = s.slice(0, -1).trim()
  }
  return s
    .normalize('NFKD')
    .replace(COMBINING_MARKS_RE, '')
    .replace(/[øØ]/g, 'o')
    .replace(/[đĐ]/g, 'd')
    .replace(/[łŁ]/g, 'l')
    .replace(MULTI_SPACE_RE, ' ')
    .toLowerCase()
}

/**
 * ~132 real major cities (China tier-1/2/3 & provincial capitals + global major and iconic rainy cities).
 * First 12 entries double as the curated default suggestions when search query is empty.
 */
export const CURATED_WEATHER_CITIES: readonly CuratedWeatherCity[] = Object.freeze([
  // Curated default top 12 (balanced China + global major/rainy cities)
  { id: 'beijing', zh: '北京', en: 'Beijing', region: '中国 / China', lat: 39.9, lon: 116.41, aliases: ['peking', 'bj'] },
  { id: 'shanghai', zh: '上海', en: 'Shanghai', region: '中国 / China', lat: 31.23, lon: 121.47, aliases: ['sh'] },
  { id: 'hangzhou', zh: '杭州', en: 'Hangzhou', region: '浙江 / China', lat: 30.27, lon: 120.15, aliases: ['hz'] },
  { id: 'shenzhen', zh: '深圳', en: 'Shenzhen', region: '广东 / China', lat: 22.54, lon: 114.06, aliases: ['sz'] },
  { id: 'guangzhou', zh: '广州', en: 'Guangzhou', region: '广东 / China', lat: 23.13, lon: 113.26, aliases: ['canton', 'gz'] },
  { id: 'chengdu', zh: '成都', en: 'Chengdu', region: '四川 / China', lat: 30.57, lon: 104.07, aliases: ['cd'] },
  { id: 'tokyo', zh: '东京', en: 'Tokyo', region: '日本 / Japan', lat: 35.68, lon: 139.65, aliases: ['tokyo-to'] },
  { id: 'london', zh: '伦敦', en: 'London', region: '英国 / UK', lat: 51.51, lon: -0.13 },
  { id: 'seattle', zh: '西雅图', en: 'Seattle', region: '美国 / USA', lat: 47.61, lon: -122.33 },
  { id: 'bergen', zh: '卑尔根', en: 'Bergen', region: '挪威 / Norway', lat: 60.39, lon: 5.32 },
  { id: 'singapore', zh: '新加坡', en: 'Singapore', region: '新加坡 / Singapore', lat: 1.35, lon: 103.82, aliases: ['sg'] },
  { id: 'seoul', zh: '首尔', en: 'Seoul', region: '韩国 / South Korea', lat: 37.57, lon: 126.98 },

  // China — Municipalities, Provincial Capitals & Major Cities
  { id: 'chongqing', zh: '重庆', en: 'Chongqing', region: '中国 / China', lat: 29.56, lon: 106.55, aliases: ['cq'] },
  { id: 'tianjin', zh: '天津', en: 'Tianjin', region: '中国 / China', lat: 39.08, lon: 117.2, aliases: ['tj'] },
  { id: 'nanjing', zh: '南京', en: 'Nanjing', region: '江苏 / China', lat: 32.06, lon: 118.8, aliases: ['nj'] },
  { id: 'wuhan', zh: '武汉', en: 'Wuhan', region: '湖北 / China', lat: 30.59, lon: 114.31, aliases: ['wh'] },
  { id: 'suzhou', zh: '苏州', en: 'Suzhou', region: '江苏 / China', lat: 31.3, lon: 120.59 },
  { id: 'xian', zh: '西安', en: "Xi'an", region: '陕西 / China', lat: 34.34, lon: 108.94, aliases: ['xian', 'xi an'] },
  { id: 'changsha', zh: '长沙', en: 'Changsha', region: '湖南 / China', lat: 28.23, lon: 112.94 },
  { id: 'zhengzhou', zh: '郑州', en: 'Zhengzhou', region: '河南 / China', lat: 34.75, lon: 113.62 },
  { id: 'qingdao', zh: '青岛', en: 'Qingdao', region: '山东 / China', lat: 36.07, lon: 120.38, aliases: ['tsingtao'] },
  { id: 'ningbo', zh: '宁波', en: 'Ningbo', region: '浙江 / China', lat: 29.87, lon: 121.54 },
  { id: 'xiamen', zh: '厦门', en: 'Xiamen', region: '福建 / China', lat: 24.48, lon: 118.09, aliases: ['amoy'] },
  { id: 'fuzhou', zh: '福州', en: 'Fuzhou', region: '福建 / China', lat: 26.07, lon: 119.3 },
  { id: 'hefei', zh: '合肥', en: 'Hefei', region: '安徽 / China', lat: 31.82, lon: 117.23 },
  { id: 'jinan', zh: '济南', en: 'Jinan', region: '山东 / China', lat: 36.65, lon: 117.12 },
  { id: 'dalian', zh: '大连', en: 'Dalian', region: '辽宁 / China', lat: 38.91, lon: 121.61 },
  { id: 'shenyang', zh: '沈阳', en: 'Shenyang', region: '辽宁 / China', lat: 41.81, lon: 123.43 },
  { id: 'harbin', zh: '哈尔滨', en: 'Harbin', region: '黑龙江 / China', lat: 45.8, lon: 126.53, aliases: ['haerbin'] },
  { id: 'changchun', zh: '长春', en: 'Changchun', region: '吉林 / China', lat: 43.82, lon: 125.32 },
  { id: 'kunming', zh: '昆明', en: 'Kunming', region: '云南 / China', lat: 24.88, lon: 102.83 },
  { id: 'guiyang', zh: '贵阳', en: 'Guiyang', region: '贵州 / China', lat: 26.65, lon: 106.63 },
  { id: 'nanning', zh: '南宁', en: 'Nanning', region: '广西 / China', lat: 22.82, lon: 108.37 },
  { id: 'haikou', zh: '海口', en: 'Haikou', region: '海南 / China', lat: 20.04, lon: 110.2 },
  { id: 'sanya', zh: '三亚', en: 'Sanya', region: '海南 / China', lat: 18.25, lon: 109.51 },
  { id: 'nanchang', zh: '南昌', en: 'Nanchang', region: '江西 / China', lat: 28.68, lon: 115.86 },
  { id: 'taiyuan', zh: '太原', en: 'Taiyuan', region: '山西 / China', lat: 37.87, lon: 112.55 },
  { id: 'shijiazhuang', zh: '石家庄', en: 'Shijiazhuang', region: '河北 / China', lat: 38.04, lon: 114.51 },
  { id: 'hohhot', zh: '呼和浩特', en: 'Hohhot', region: '内蒙古 / China', lat: 40.84, lon: 111.75, aliases: ['huhehaote'] },
  { id: 'lanzhou', zh: '兰州', en: 'Lanzhou', region: '甘肃 / China', lat: 36.06, lon: 103.83 },
  { id: 'xining', zh: '西宁', en: 'Xining', region: '青海 / China', lat: 36.62, lon: 101.78 },
  { id: 'yinchuan', zh: '银川', en: 'Yinchuan', region: '宁夏 / China', lat: 38.49, lon: 106.23 },
  { id: 'urumqi', zh: '乌鲁木齐', en: 'Urumqi', region: '新疆 / China', lat: 43.83, lon: 87.62, aliases: ['wulumuqi', 'urumchi'] },
  { id: 'lhasa', zh: '拉萨', en: 'Lhasa', region: '西藏 / China', lat: 29.65, lon: 91.17, aliases: ['lasa'] },

  // China — Tier 2/3 & Notable Cities
  { id: 'wuxi', zh: '无锡', en: 'Wuxi', region: '江苏 / China', lat: 31.49, lon: 120.31 },
  { id: 'changzhou', zh: '常州', en: 'Changzhou', region: '江苏 / China', lat: 31.81, lon: 119.97 },
  { id: 'nantong', zh: '南通', en: 'Nantong', region: '江苏 / China', lat: 31.98, lon: 120.89 },
  { id: 'yangzhou', zh: '扬州', en: 'Yangzhou', region: '江苏 / China', lat: 32.39, lon: 119.41 },
  { id: 'xuzhou', zh: '徐州', en: 'Xuzhou', region: '江苏 / China', lat: 34.2, lon: 117.28 },
  { id: 'wenzhou', zh: '温州', en: 'Wenzhou', region: '浙江 / China', lat: 27.99, lon: 120.7 },
  { id: 'jiaxing', zh: '嘉兴', en: 'Jiaxing', region: '浙江 / China', lat: 30.75, lon: 120.76 },
  { id: 'shaoxing', zh: '绍兴', en: 'Shaoxing', region: '浙江 / China', lat: 30.03, lon: 120.58 },
  { id: 'jinhua', zh: '金华', en: 'Jinhua', region: '浙江 / China', lat: 29.08, lon: 119.65 },
  { id: 'taizhou-zj', zh: '台州', en: 'Taizhou', region: '浙江 / China', lat: 28.66, lon: 121.42 },
  { id: 'zhoushan', zh: '舟山', en: 'Zhoushan', region: '浙江 / China', lat: 29.99, lon: 122.21 },
  { id: 'zhuhai', zh: '珠海', en: 'Zhuhai', region: '广东 / China', lat: 22.27, lon: 113.58 },
  { id: 'foshan', zh: '佛山', en: 'Foshan', region: '广东 / China', lat: 23.02, lon: 113.12 },
  { id: 'dongguan', zh: '东莞', en: 'Dongguan', region: '广东 / China', lat: 23.02, lon: 113.75 },
  { id: 'huizhou', zh: '惠州', en: 'Huizhou', region: '广东 / China', lat: 23.11, lon: 114.42 },
  { id: 'zhongshan', zh: '中山', en: 'Zhongshan', region: '广东 / China', lat: 22.52, lon: 113.39 },
  { id: 'shantou', zh: '汕头', en: 'Shantou', region: '广东 / China', lat: 23.35, lon: 116.68 },
  { id: 'quanzhou', zh: '泉州', en: 'Quanzhou', region: '福建 / China', lat: 24.87, lon: 118.68 },
  { id: 'zhangzhou', zh: '漳州', en: 'Zhangzhou', region: '福建 / China', lat: 24.51, lon: 117.65 },
  { id: 'yantai', zh: '烟台', en: 'Yantai', region: '山东 / China', lat: 37.46, lon: 121.45 },
  { id: 'weihai', zh: '威海', en: 'Weihai', region: '山东 / China', lat: 37.51, lon: 122.12 },
  { id: 'weifang', zh: '潍坊', en: 'Weifang', region: '山东 / China', lat: 36.71, lon: 119.16 },
  { id: 'luoyang', zh: '洛阳', en: 'Luoyang', region: '河南 / China', lat: 34.62, lon: 112.45 },
  { id: 'yichang', zh: '宜昌', en: 'Yichang', region: '湖北 / China', lat: 30.69, lon: 111.29 },
  { id: 'xiangyang', zh: '襄阳', en: 'Xiangyang', region: '湖北 / China', lat: 32.01, lon: 112.12 },
  { id: 'mianyang', zh: '绵阳', en: 'Mianyang', region: '四川 / China', lat: 31.47, lon: 104.68 },
  { id: 'guilin', zh: '桂林', en: 'Guilin', region: '广西 / China', lat: 25.27, lon: 110.29 },
  { id: 'dali', zh: '大理', en: 'Dali', region: '云南 / China', lat: 25.61, lon: 100.27 },
  { id: 'lijiang', zh: '丽江', en: 'Lijiang', region: '云南 / China', lat: 26.86, lon: 100.23 },
  { id: 'tangshan', zh: '唐山', en: 'Tangshan', region: '河北 / China', lat: 39.63, lon: 118.18 },
  { id: 'baoding', zh: '保定', en: 'Baoding', region: '河北 / China', lat: 38.87, lon: 115.46 },
  { id: 'wuhu', zh: '芜湖', en: 'Wuhu', region: '安徽 / China', lat: 31.35, lon: 118.43 },
  { id: 'ganzhou', zh: '赣州', en: 'Ganzhou', region: '江西 / China', lat: 25.83, lon: 114.93 },
  { id: 'zunyi', zh: '遵义', en: 'Zunyi', region: '贵州 / China', lat: 27.73, lon: 106.93 },
  { id: 'qinhuangdao', zh: '秦皇岛', en: 'Qinhuangdao', region: '河北 / China', lat: 39.94, lon: 119.6 },
  { id: 'baotou', zh: '包头', en: 'Baotou', region: '内蒙古 / China', lat: 40.66, lon: 109.84 },
  { id: 'huangshan', zh: '黄山', en: 'Huangshan', region: '安徽 / China', lat: 29.71, lon: 118.34 },

  // Hong Kong, Macau & Taiwan
  { id: 'hong-kong', zh: '香港', en: 'Hong Kong', region: '中国香港 / Hong Kong', lat: 22.32, lon: 114.17, aliases: ['hk', 'hongkong'] },
  { id: 'macau', zh: '澳门', en: 'Macau', region: '中国澳门 / Macau', lat: 22.2, lon: 113.54, aliases: ['macao'] },
  { id: 'taipei', zh: '台北', en: 'Taipei', region: '中国台湾 / Taiwan', lat: 25.03, lon: 121.57, aliases: ['taibei'] },
  { id: 'taichung', zh: '台中', en: 'Taichung', region: '中国台湾 / Taiwan', lat: 24.15, lon: 120.67, aliases: ['taizhong'] },
  { id: 'kaohsiung', zh: '高雄', en: 'Kaohsiung', region: '中国台湾 / Taiwan', lat: 22.63, lon: 120.3, aliases: ['gaoxiong'] },

  // East & Southeast Asia
  { id: 'kyoto', zh: '京都', en: 'Kyoto', region: '日本 / Japan', lat: 35.01, lon: 135.77 },
  { id: 'osaka', zh: '大阪', en: 'Osaka', region: '日本 / Japan', lat: 34.69, lon: 135.5 },
  { id: 'yokohama', zh: '横滨', en: 'Yokohama', region: '日本 / Japan', lat: 35.44, lon: 139.64 },
  { id: 'sapporo', zh: '札幌', en: 'Sapporo', region: '日本 / Japan', lat: 43.06, lon: 141.35 },
  { id: 'fukuoka', zh: '福冈', en: 'Fukuoka', region: '日本 / Japan', lat: 33.59, lon: 130.4 },
  { id: 'nagoya', zh: '名古屋', en: 'Nagoya', region: '日本 / Japan', lat: 35.18, lon: 136.91 },
  { id: 'naha', zh: '那霸', en: 'Naha', region: '日本冲绳 / Japan', lat: 26.21, lon: 127.68, aliases: ['okinawa', '冲绳'] },
  { id: 'busan', zh: '釜山', en: 'Busan', region: '韩国 / South Korea', lat: 35.18, lon: 129.08, aliases: ['pusan'] },
  { id: 'jeju', zh: '济州', en: 'Jeju', region: '韩国 / South Korea', lat: 33.5, lon: 126.53, aliases: ['济州岛', 'jeju city'] },
  { id: 'bangkok', zh: '曼谷', en: 'Bangkok', region: '泰国 / Thailand', lat: 13.76, lon: 100.5 },
  { id: 'kuala-lumpur', zh: '吉隆坡', en: 'Kuala Lumpur', region: '马来西亚 / Malaysia', lat: 3.14, lon: 101.69, aliases: ['kl'] },
  { id: 'ho-chi-minh', zh: '胡志明市', en: 'Ho Chi Minh City', region: '越南 / Vietnam', lat: 10.82, lon: 106.63, aliases: ['saigon', 'hcmc', 'ho chi minh', '西贡'] },
  { id: 'hanoi', zh: '河内', en: 'Hanoi', region: '越南 / Vietnam', lat: 21.03, lon: 105.85 },
  { id: 'manila', zh: '马尼拉', en: 'Manila', region: '菲律宾 / Philippines', lat: 14.6, lon: 120.98 },
  { id: 'jakarta', zh: '雅加达', en: 'Jakarta', region: '印度尼西亚 / Indonesia', lat: -6.21, lon: 106.85 },
  { id: 'bali', zh: '巴厘岛', en: 'Bali', region: '印度尼西亚 / Indonesia', lat: -8.67, lon: 115.21, aliases: ['denpasar', '登巴萨'] },

  // South & West Asia
  { id: 'mumbai', zh: '孟买', en: 'Mumbai', region: '印度 / India', lat: 19.08, lon: 72.88, aliases: ['bombay'] },
  { id: 'bengaluru', zh: '班加罗尔', en: 'Bengaluru', region: '印度 / India', lat: 12.97, lon: 77.59, aliases: ['bangalore'] },
  { id: 'new-delhi', zh: '新德里', en: 'New Delhi', region: '印度 / India', lat: 28.61, lon: 77.21, aliases: ['delhi', '德里'] },
  { id: 'dubai', zh: '迪拜', en: 'Dubai', region: '阿联酋 / UAE', lat: 25.2, lon: 55.27 },
  { id: 'istanbul', zh: '伊斯坦布尔', en: 'Istanbul', region: '土耳其 / Turkey', lat: 41.01, lon: 28.98 },

  // Europe — Nordic, Rainy Atlantic & Major Capitals
  { id: 'edinburgh', zh: '爱丁堡', en: 'Edinburgh', region: '英国 / UK', lat: 55.95, lon: -3.19 },
  { id: 'manchester', zh: '曼彻斯特', en: 'Manchester', region: '英国 / UK', lat: 53.48, lon: -2.24 },
  { id: 'dublin', zh: '都柏林', en: 'Dublin', region: '爱尔兰 / Ireland', lat: 53.35, lon: -6.26 },
  { id: 'oslo', zh: '奥斯陆', en: 'Oslo', region: '挪威 / Norway', lat: 59.91, lon: 10.75 },
  { id: 'trondheim', zh: '特隆赫姆', en: 'Trondheim', region: '挪威 / Norway', lat: 63.43, lon: 10.4 },
  { id: 'tromso', zh: '特罗姆瑟', en: 'Tromsø', region: '挪威 / Norway', lat: 69.65, lon: 18.96, aliases: ['tromso'] },
  { id: 'stockholm', zh: '斯德哥尔摩', en: 'Stockholm', region: '瑞典 / Sweden', lat: 59.33, lon: 18.07 },
  { id: 'gothenburg', zh: '哥德堡', en: 'Gothenburg', region: '瑞典 / Sweden', lat: 57.71, lon: 11.97, aliases: ['goteborg'] },
  { id: 'helsinki', zh: '赫尔辛基', en: 'Helsinki', region: '芬兰 / Finland', lat: 60.17, lon: 24.94 },
  { id: 'copenhagen', zh: '哥本哈根', en: 'Copenhagen', region: '丹麦 / Denmark', lat: 55.68, lon: 12.57, aliases: ['kobenhavn'] },
  { id: 'reykjavik', zh: '雷克雅未克', en: 'Reykjavik', region: '冰岛 / Iceland', lat: 64.15, lon: -21.94 },
  { id: 'paris', zh: '巴黎', en: 'Paris', region: '法国 / France', lat: 48.86, lon: 2.35 },
  { id: 'amsterdam', zh: '阿姆斯特丹', en: 'Amsterdam', region: '荷兰 / Netherlands', lat: 52.37, lon: 4.9 },
  { id: 'brussels', zh: '布鲁塞尔', en: 'Brussels', region: '比利时 / Belgium', lat: 50.85, lon: 4.35, aliases: ['bruxelles'] },
  { id: 'berlin', zh: '柏林', en: 'Berlin', region: '德国 / Germany', lat: 52.52, lon: 13.41 },
  { id: 'munich', zh: '慕尼黑', en: 'Munich', region: '德国 / Germany', lat: 48.14, lon: 11.58, aliases: ['munchen', 'muenchen'] },
  { id: 'hamburg', zh: '汉堡', en: 'Hamburg', region: '德国 / Germany', lat: 53.55, lon: 9.99 },
  { id: 'frankfurt', zh: '法兰克福', en: 'Frankfurt', region: '德国 / Germany', lat: 50.11, lon: 8.68 },
  { id: 'zurich', zh: '苏黎世', en: 'Zurich', region: '瑞士 / Switzerland', lat: 47.37, lon: 8.54, aliases: ['zuerich', 'zürich'] },
  { id: 'geneva', zh: '日内瓦', en: 'Geneva', region: '瑞士 / Switzerland', lat: 46.2, lon: 6.14, aliases: ['geneve'] },
  { id: 'vienna', zh: '维也纳', en: 'Vienna', region: '奥地利 / Austria', lat: 48.21, lon: 16.37, aliases: ['wien'] },
  { id: 'prague', zh: '布拉格', en: 'Prague', region: '捷克 / Czechia', lat: 50.08, lon: 14.44, aliases: ['praha'] },
  { id: 'warsaw', zh: '华沙', en: 'Warsaw', region: '波兰 / Poland', lat: 52.23, lon: 21.01, aliases: ['warszawa'] },
  { id: 'madrid', zh: '马德里', en: 'Madrid', region: '西班牙 / Spain', lat: 40.42, lon: -3.7 },
  { id: 'barcelona', zh: '巴塞罗那', en: 'Barcelona', region: '西班牙 / Spain', lat: 41.39, lon: 2.17 },
  { id: 'lisbon', zh: '里斯本', en: 'Lisbon', region: '葡萄牙 / Portugal', lat: 38.72, lon: -9.14, aliases: ['lisboa'] },
  { id: 'rome', zh: '罗马', en: 'Rome', region: '意大利 / Italy', lat: 41.9, lon: 12.5, aliases: ['roma'] },
  { id: 'milan', zh: '米兰', en: 'Milan', region: '意大利 / Italy', lat: 45.46, lon: 9.19, aliases: ['milano'] },
  { id: 'venice', zh: '威尼斯', en: 'Venice', region: '意大利 / Italy', lat: 45.44, lon: 12.32, aliases: ['venezia'] },
  { id: 'athens', zh: '雅典', en: 'Athens', region: '希腊 / Greece', lat: 37.98, lon: 23.73 },

  // Americas
  { id: 'portland', zh: '波特兰', en: 'Portland', region: '美国 / USA', lat: 45.52, lon: -122.68 },
  { id: 'vancouver', zh: '温哥华', en: 'Vancouver', region: '加拿大 / Canada', lat: 49.28, lon: -123.12 },
  { id: 'san-francisco', zh: '旧金山', en: 'San Francisco', region: '美国 / USA', lat: 37.77, lon: -122.42, aliases: ['sf', '三藩市'] },
  { id: 'los-angeles', zh: '洛杉矶', en: 'Los Angeles', region: '美国 / USA', lat: 34.05, lon: -118.24, aliases: ['la'] },
  { id: 'new-york', zh: '纽约', en: 'New York', region: '美国 / USA', lat: 40.71, lon: -74.01, aliases: ['nyc', 'new york city'] },
  { id: 'boston', zh: '波士顿', en: 'Boston', region: '美国 / USA', lat: 42.36, lon: -71.06 },
  { id: 'chicago', zh: '芝加哥', en: 'Chicago', region: '美国 / USA', lat: 41.88, lon: -87.63 },
  { id: 'washington-dc', zh: '华盛顿', en: 'Washington, D.C.', region: '美国 / USA', lat: 38.91, lon: -77.04, aliases: ['washington', 'washington dc', 'dc'] },
  { id: 'miami', zh: '迈阿密', en: 'Miami', region: '美国 / USA', lat: 25.76, lon: -80.19 },
  { id: 'austin', zh: '奥斯汀', en: 'Austin', region: '美国 / USA', lat: 30.27, lon: -97.74 },
  { id: 'toronto', zh: '多伦多', en: 'Toronto', region: '加拿大 / Canada', lat: 43.65, lon: -79.38 },
  { id: 'montreal', zh: '蒙特利尔', en: 'Montreal', region: '加拿大 / Canada', lat: 45.5, lon: -73.57 },
  { id: 'mexico-city', zh: '墨西哥城', en: 'Mexico City', region: '墨西哥 / Mexico', lat: 19.43, lon: -99.13, aliases: ['cdmx'] },
  { id: 'sao-paulo', zh: '圣保罗', en: 'São Paulo', region: '巴西 / Brazil', lat: -23.55, lon: -46.63, aliases: ['sao paulo'] },
  { id: 'buenos-aires', zh: '布宜诺斯艾利斯', en: 'Buenos Aires', region: '阿根廷 / Argentina', lat: -34.6, lon: -58.38 },

  // Oceania & Africa
  { id: 'sydney', zh: '悉尼', en: 'Sydney', region: '澳大利亚 / Australia', lat: -33.87, lon: 151.21 },
  { id: 'melbourne', zh: '墨尔本', en: 'Melbourne', region: '澳大利亚 / Australia', lat: -37.81, lon: 144.96 },
  { id: 'auckland', zh: '奥克兰', en: 'Auckland', region: '新西兰 / New Zealand', lat: -36.85, lon: 174.76 },
  { id: 'wellington', zh: '惠灵顿', en: 'Wellington', region: '新西兰 / New Zealand', lat: -41.29, lon: 174.78 },
  { id: 'cape-town', zh: '开普敦', en: 'Cape Town', region: '南非 / South Africa', lat: -33.92, lon: 18.42 },
  { id: 'cairo', zh: '开罗', en: 'Cairo', region: '埃及 / Egypt', lat: 30.04, lon: 31.24 },
])

interface IndexedCity {
  readonly city: CuratedWeatherCity
  readonly exactKeys: readonly string[]
  readonly regionNorm: string
}

const INDEXED_CITIES: readonly IndexedCity[] = CURATED_WEATHER_CITIES.map((city) => {
  const keys = new Set<string>()
  const addKey = (val: string) => {
    const norm = normalizeText(val)
    if (norm) keys.add(norm)
    const rawLower = val.trim().toLowerCase()
    if (rawLower) keys.add(rawLower)
  }
  addKey(city.zh)
  addKey(city.en)
  if (city.aliases) {
    for (const alias of city.aliases) {
      addKey(alias)
    }
  }
  return {
    city,
    exactKeys: Array.from(keys),
    regionNorm: normalizeText(city.region),
  }
})

const EXACT_LOOKUP = new Map<string, CuratedWeatherCity>()
for (const entry of INDEXED_CITIES) {
  for (const key of entry.exactKeys) {
    if (!EXACT_LOOKUP.has(key)) {
      EXACT_LOOKUP.set(key, entry.city)
    }
  }
}

/**
 * Exact normalized match on `zh`, `en`, or `aliases` (trimming whitespace and optional trailing `市`).
 */
export function findCuratedWeatherCity(query: string): CuratedWeatherCity | null {
  if (typeof query !== 'string') return null
  const norm = normalizeText(query)
  if (!norm) return null
  const direct = EXACT_LOOKUP.get(norm)
  if (direct) return direct
  const rawLower = query.trim().toLowerCase()
  return EXACT_LOOKUP.get(rawLower) ?? null
}

/**
 * Case-insensitive prefix/substring search across `zh`, `en`, `region`, and `aliases`.
 * Returns curated default suggestions when `query` is empty.
 */
export function searchCuratedWeatherCities(query: string, limit = 12): CuratedWeatherCity[] {
  const max = Math.max(0, Math.floor(limit))
  if (max === 0) return []

  const norm = typeof query === 'string' ? normalizeText(query) : ''
  if (!norm) {
    return CURATED_WEATHER_CITIES.slice(0, max)
  }

  const tier0: CuratedWeatherCity[] = [] // exact match on zh/en/alias
  const tier1: CuratedWeatherCity[] = [] // prefix match on zh/en/alias
  const tier2: CuratedWeatherCity[] = [] // substring match on zh/en/alias
  const tier3: CuratedWeatherCity[] = [] // substring match on region

  for (const entry of INDEXED_CITIES) {
    let bestTier = 4
    for (const key of entry.exactKeys) {
      if (key === norm) {
        bestTier = 0
        break
      }
      if (key.startsWith(norm)) {
        bestTier = Math.min(bestTier, 1)
      } else if (key.includes(norm)) {
        bestTier = Math.min(bestTier, 2)
      }
    }
    if (bestTier === 4 && entry.regionNorm.includes(norm)) {
      bestTier = 3
    }
    if (bestTier === 0) tier0.push(entry.city)
    else if (bestTier === 1) tier1.push(entry.city)
    else if (bestTier === 2) tier2.push(entry.city)
    else if (bestTier === 3) tier3.push(entry.city)
  }

  return [...tier0, ...tier1, ...tier2, ...tier3].slice(0, max)
}
