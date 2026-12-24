// =====================================================
// TechReg Task Tracker — публичные настройки Supabase
//
// Сюда вставляются ТОЛЬКО:
//   supabaseUrl            — Project URL, например https://abcd1234.supabase.co
//   supabasePublishableKey — publishable key (sb_publishable_...) или anon public key
//
// Эти значения публичные: они видны в браузере любому посетителю,
// а доступ к задачам защищают политики RLS в базе.
//
// НИКОГДА не вставляйте сюда секретный ключ (sb_secret_... или
// service_role) и пароль базы данных. Приложение откажется работать
// с секретным ключом.
//
// Пока поля пустые, приложение работает только в гостевом режиме.
//
// googleAuthEnabled — показывать кнопку «Войти через Google». Включать
// (true) только после настройки провайдера Google в Supabase
// (Authentication -> Sign In / Providers -> Google: Client ID и Client
// Secret из Google Cloud). Секрет Google хранится в Supabase, не здесь.
//
// phoneLinkEnabled — показывать в аккаунте привязку телефона по коду из SMS
// (Supabase Auth: updateUser + verifyOtp). Включать только после настройки
// провайдера Phone и SMS-провайдера в Supabase (платная услуга).
//
// whatsappVerifyEnabled — показывать в аккаунте привязку номера через WhatsApp
// (обратная проверка: приложение выдаёт код, пользователь сам отправляет его
// в WhatsApp, сервер проверяет сообщение). Включать только после применения
// миграции 20261116120000 и развёртывания функции whatsapp-webhook.
// whatsappNumber — номер WhatsApp, на который пишут (Twilio; для Sandbox —
// номер из Twilio Console → Messaging → Try it out → WhatsApp). Номер публичный.
//
// phoneLoginEnabled — показывать вход по номеру телефона. Входит только
// СУЩЕСТВУЮЩИЙ пользователь, у которого номер подтверждён в Supabase Auth
// (например, через WhatsApp): запрос кода с shouldCreateUser: false, новый
// пользователь не создаётся. Нужен провайдер Phone в Supabase.
// phoneLoginChannel — канал кода для входа: 'sms' или 'whatsapp' (поддержку
// WhatsApp для вашего провайдера Supabase проверить отдельно).
// =====================================================
window.TECHREG_CONFIG = {
  supabaseUrl: 'https://gxqpululgxyvisccxilp.supabase.co',
  supabasePublishableKey: 'sb_publishable_BTnP9uhdI2bZxUtNixkwEw_JEQa3B6i',
  googleAuthEnabled: true,
  phoneLinkEnabled: true,
  whatsappVerifyEnabled: false,
  whatsappNumber: '+14155238886',
  phoneLoginEnabled: true,
  phoneLoginChannel: 'sms'
};

// Превью Vercel (любой адрес *.vercel.app, кроме рабочего) не подключается к
// рабочей базе: там только гостевой режим, задачи остаются в браузере.
(function () {
  if (typeof location === 'undefined') return; // /api/health читает этот файл на сервере
  var host = location.hostname;
  if (/\.vercel\.app$/.test(host) && host !== 'techreg-task-tracker.vercel.app') {
    window.TECHREG_CONFIG.supabaseUrl = '';
    window.TECHREG_CONFIG.supabasePublishableKey = '';
  }
})();
