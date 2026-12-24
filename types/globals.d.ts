// Описания для проверки типов (tsc --checkJs). В браузер и на сервер этот файл не попадает.
// Скрипты подключаются обычными <script>, поэтому общие объекты живут на window.
declare var TechRegCloud: any;
declare var TechRegReminders: any;
declare var TECHREG_CONFIG: any;
declare var process: { env: Record<string, string | undefined> };
declare var global: any;
interface Window {
  TechRegCloud: any;
  TechRegReminders: any;
  TECHREG_CONFIG: any;
  supabase: any;
}
// app.js берёт поля форм через getElementById и querySelector: тип поля там не уточняется.
interface Document {
  getElementById(elementId: string): any;
}
interface ParentNode {
  querySelector(selectors: string): any;
}

// Основные формы данных приложения
interface Task {
  id?: any;
  title: string;
  priority: string;
  deadline: string;
  status: string;
  periodId?: any;
  [key: string]: any;
}
// Строка из базы и ответ сервера приходят извне, поэтому поля заранее не заданы
type DbRow = Record<string, any>;
type CloudUser = Record<string, any>;
type AppConfig = Record<string, any>;
type ReminderSettings = Record<string, boolean>;
type ServerResponse = { statusCode: number; setHeader(name: string, value: string): void; end(text: string): void };
