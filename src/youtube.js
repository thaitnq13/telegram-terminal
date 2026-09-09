// Tìm video đầu tiên trên YouTube mà KHÔNG cần API key: trang kết quả tìm kiếm
// nhúng sẵn toàn bộ dữ liệu trong biến `ytInitialData`, chỉ cần bóc ra là có
// videoId. Nhờ vậy /yt mở thẳng trang phát thay vì bắt bấm chọn bằng tay.
//
// Lưu ý: fetch ở đây là ẩn danh (không cookie đăng nhập) nên thứ tự kết quả có
// thể lệch chút so với YouTube trên máy bạn — vị trí đầu thì hầu như luôn khớp.

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const FETCH_TIMEOUT_MS = 15_000;

export const watchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;
export const searchUrl = (q) =>
  `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`;
export const HOME_URL = 'https://www.youtube.com/';

// Đường chuẩn: đi đúng cây kết quả nên bỏ qua được quảng cáo và các "shelf"
// (kênh, playlist, "mọi người cũng xem") — chỉ nhận videoRenderer thật.
function pickFromInitialData(html) {
  const m =
    html.match(/ytInitialData\s*=\s*(\{.+?\});<\/script>/s) ||
    html.match(/ytInitialData"\]\s*=\s*(\{.+?\});/s);
  if (!m) return null;
  let data;
  try {
    data = JSON.parse(m[1]);
  } catch {
    return null;
  }
  const secs =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer
      ?.contents || [];
  for (const s of secs) {
    for (const it of s?.itemSectionRenderer?.contents || []) {
      const v = it?.videoRenderer;
      if (!v?.videoId) continue;
      return {
        id: v.videoId,
        title: v.title?.runs?.[0]?.text || v.title?.simpleText || '',
        channel: v.ownerText?.runs?.[0]?.text?.trim() || '',
        length: v.lengthText?.simpleText || '',
        views: v.shortViewCountText?.simpleText || '',
      };
    }
  }
  return null;
}

// Dự phòng khi YouTube đổi cấu trúc JSON: quét thô videoId đầu tiên. Kém chính
// xác hơn (có thể trúng quảng cáo) nhưng vẫn hơn là báo lỗi rồi bỏ đó.
function pickByRegex(html) {
  const m = html.match(/"videoId"\s*:\s*"([A-Za-z0-9_-]{11})"/);
  return m ? { id: m[1], title: '', channel: '', length: '', views: '' } : null;
}

export async function firstVideo(query, signal) {
  // Ghép signal của phiên (/cancel, timeout) với timeout riêng của request:
  // không có timeout riêng thì cấu hình command_timeout_seconds=0 sẽ treo mãi.
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const merged =
    signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : signal || timeout;

  const res = await fetch(`${searchUrl(query)}&hl=vi&gl=VN`, {
    headers: {
      'user-agent': UA,
      'accept-language': 'vi,en;q=0.8',
      // Không có cookie này thì một số vùng bị chặn ở trang xin phép cookie.
      cookie: 'CONSENT=YES+1',
    },
    signal: merged,
  });
  if (!res.ok) throw new Error(`YouTube trả về ${res.status}`);
  const html = await res.text();

  const v = pickFromInitialData(html) || pickByRegex(html);
  if (!v) throw new Error('không đọc được kết quả tìm kiếm');
  return v;
}

// Dòng mô tả video để gửi về Telegram.
export const videoLabel = (v) =>
  [v.channel, v.length, v.views].filter(Boolean).join(' · ');
