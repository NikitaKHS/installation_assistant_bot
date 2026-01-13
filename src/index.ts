import { Telegraf, Markup, Context } from 'telegraf';
import { PrismaClient } from '@prisma/client';
import * as cron from 'node-cron';
import * as dotenv from 'dotenv';
import * as crypto from 'crypto';

dotenv.config();

const bot = new Telegraf(process.env.BOT_TOKEN!);
const prisma = new PrismaClient();

interface SessionData {
  awaitingServerName?: { category: string };
  awaitingRack?: { serverId: string };
  awaitingSerialNumber?: { serverId: string };
  awaitingIp?: { serverId: string };
  awaitingPortNumber?: { serverId: string; category: string };
  awaitingSwitch?: { serverId: string; category: string; portNumber: string };
  awaitingSocket?: { serverId: string; portId: string };
  awaitingTask?: { serverId: string };
}

const sessions = new Map<number, SessionData>();
const shareTokens = new Map<string, string>();

const getSession = (userId: number): SessionData => {
  if (!sessions.has(userId)) {
    sessions.set(userId, {});
  }
  return sessions.get(userId)!;
};

const clearSession = (userId: number) => {
  sessions.set(userId, {});
};

const hasAccess = async (userId: string, serverId: string): Promise<boolean> => {
  const server = await prisma.server.findUnique({ where: { id: serverId } });
  if (!server) return false;
  if (server.ownerId === userId) return true;

  // Проверяем, есть ли партнёрство между владельцем сервера и текущим пользователем
  const partnership = await prisma.partnership.findFirst({
    where: {
      ownerId: server.ownerId,
      partnerId: userId
    }
  });

  return !!partnership;
};

const getMainMenu = () => {
  return Markup.keyboard([
    ['➕ Добавить сервер', '📋 Мои серверы'],
    ['📊 Отчёт', '🔗 Пригласить']
  ]).resize();
};

bot.command('start', async (ctx) => {
  await ctx.reply(
    'Привет! Я помогу тебе отслеживать монтаж серверов.\n\n' +
    'Выбери действие на клавиатуре ниже:',
    getMainMenu()
  );
});

bot.hears('➕ Добавить сервер', async (ctx) => {
  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('Интернет', 'servercat_internet')],
    [Markup.button.callback('Локалка', 'servercat_local')],
    [Markup.button.callback('Оптика', 'servercat_optics')],
    [Markup.button.callback('Своё название', 'servercat_custom')]
  ]);

  await ctx.reply('Выбери категорию:', keyboard);
});

bot.hears('📋 Мои серверы', async (ctx) => {
  const userId = ctx.from.id.toString();

  // Свои серверы
  const ownServers = await prisma.server.findMany({
    where: { ownerId: userId },
    include: { ports: true, tasks: true },
    orderBy: { createdAt: 'desc' }
  });

  // Находим всех владельцев, с которыми есть партнёрство
  const partnerships = await prisma.partnership.findMany({
    where: { partnerId: userId }
  });

  const partnerOwnerIds = partnerships.map((p: any) => p.ownerId);

  // Серверы всех партнёров
  const partnerServers = await prisma.server.findMany({
    where: {
      ownerId: { in: partnerOwnerIds }
    },
    include: { ports: true, tasks: true },
    orderBy: { createdAt: 'desc' }
  });

  const allServers = [...ownServers, ...partnerServers];

  if (allServers.length === 0) {
    await ctx.reply('Пока нет серверов. Нажми "➕ Добавить сервер"');
    return;
  }

  for (const server of allServers) {
    await sendServerInfo(ctx, server);
  }
});

bot.hears('📊 Отчёт', async (ctx) => {
  const userId = ctx.from.id.toString();
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  // Свои серверы за сегодня
  const ownServers = await prisma.server.findMany({
    where: {
      ownerId: userId,
      createdAt: { gte: today }
    },
    include: { tasks: true, ports: true }
  });

  // Находим всех владельцев, с которыми есть партнёрство
  const partnerships = await prisma.partnership.findMany({
    where: { partnerId: userId }
  });

  const partnerOwnerIds = partnerships.map((p: any) => p.ownerId);

  // Серверы партнёров за сегодня
  const partnerServers = await prisma.server.findMany({
    where: {
      ownerId: { in: partnerOwnerIds },
      createdAt: { gte: today }
    },
    include: { tasks: true, ports: true }
  });

  const servers = [...ownServers, ...partnerServers];

  if (servers.length === 0) {
    await ctx.reply('Сегодня ничего не монтировали');
    return;
  }

  let report = `📊 Отчёт за ${today.toLocaleDateString('ru-RU')}\n\n`;
  report += `Смонтировано: ${servers.length} шт.\n\n`;

  const allTasks = new Set<string>();

  for (let i = 0; i < servers.length; i++) {
    const server = servers[i];
    report += `${i + 1}. <code>${server.name}</code>`;
    if (server.rack) {
      report += ` (${server.rack})`;
    }
    report += '\n';

    server.tasks.forEach((task: any) => allTasks.add(task.url));
  }

  if (allTasks.size > 0) {
    report += '\nЗадачи:\n';
    Array.from(allTasks).forEach((task, idx) => {
      report += `${idx + 1}. ${task}\n`;
    });
  }

  await ctx.replyWithHTML(report, getMainMenu());
});

bot.hears('🔗 Пригласить', async (ctx) => {
  const userId = ctx.from.id.toString();

  const token = crypto.randomBytes(16).toString('hex');
  shareTokens.set(token, userId);

  const inviteLink = `https://t.me/${ctx.botInfo.username}?start=${token}`;

  await ctx.reply(
    `Ссылка-приглашение создана:\n\n${inviteLink}\n\n` +
    'Отправь её человеку, который получит доступ ко ВСЕМ твоим серверам и сможет их редактировать.',
    getMainMenu()
  );
});

async function sendServerInfo(ctx: Context, server: any, messageId?: number) {
  let message = `🖥️ <code>${server.name}</code>\n`;

  if (server.rack) {
    message += `📦 Стойка: <code>${server.rack}</code>\n`;
  }

  if (server.serialNumber) {
    message += `🔢 Серийник: <code>${server.serialNumber}</code>\n`;
  }

  if (server.ip) {
    message += `🌐 IP: <code>${server.ip}</code>\n`;
  }

  if (server.ports && server.ports.length > 0) {
    message += '\n🔌 Порты:\n';
    for (const port of server.ports) {
      message += `  • <code>${port.category}</code> → <code>${port.portNumber}</code>`;
      if (port.switchName) {
        message += ` → <code>${port.switchName}</code>`;
      }
      if (port.socketNumber) {
        message += ` (розетка <code>${port.socketNumber}</code>)`;
      }
      if (port.isMcLag) {
        message += ' - | MC-LAG';
      }
      message += '\n';
    }
  }

  if (server.tasks && server.tasks.length > 0) {
    message += '\n📋 Задачи:\n';
    for (const task of server.tasks) {
      message += `  • ${task.url}\n`;
    }
  }

  const buttons: any[] = [
    [
      Markup.button.callback('+ Стойка', `add_rack_${server.id}`),
      Markup.button.callback('+ Порт', `add_port_${server.id}`)
    ],
    [
      Markup.button.callback('+ Серийник', `add_serial_${server.id}`),
      Markup.button.callback('+ IP', `add_ip_${server.id}`)
    ],
    [
      Markup.button.callback('+ Розетка', `add_socket_${server.id}`),
      Markup.button.callback('+ Задача', `add_task_${server.id}`)
    ]
  ];

  if (server.ports.length > 0) {
    buttons.push([Markup.button.callback('⚙️ Управление портами', `manage_ports_${server.id}`)]);
  }

  if (server.tasks.length > 0) {
    buttons.push([Markup.button.callback('🗑️ Удалить задачи', `manage_${server.id}`)]);
  }

  buttons.push([Markup.button.callback('❌ Удалить сервер', `delete_${server.id}`)]);

  if (messageId) {
    try {
      await ctx.telegram.editMessageText(
        ctx.chat?.id,
        messageId,
        undefined,
        message,
        { parse_mode: 'HTML', reply_markup: Markup.inlineKeyboard(buttons).reply_markup }
      );
    } catch (err) {
      await ctx.replyWithHTML(message, Markup.inlineKeyboard(buttons));
    }
  } else {
    const sent = await ctx.replyWithHTML(message, Markup.inlineKeyboard(buttons));
    return sent.message_id;
  }
}

bot.action(/servercat_(.+)/, async (ctx) => {
  const category = ctx.match[1];
  const session = getSession(ctx.from.id);

  await ctx.answerCbQuery();

  if (category === 'custom') {
    session.awaitingServerName = { category: 'custom' };
    await ctx.reply('Введи название сервера:');
  } else {
    const categoryName = category === 'internet' ? 'Интернет' :
                        category === 'local' ? 'Локалка' : 'Оптика';
    session.awaitingServerName = { category: categoryName };
    await ctx.reply(`Введи номер (например "52" для "${categoryName} 52"):`);
  }
});

bot.action(/manage_(.+)/, async (ctx) => {
  const serverId = ctx.match[1];
  const userId = ctx.from.id.toString();

  if (!await hasAccess(userId, serverId)) {
    await ctx.answerCbQuery('Нет доступа');
    return;
  }

  const server = await prisma.server.findUnique({
    where: { id: serverId },
    include: { ports: true, tasks: true }
  });

  if (!server) {
    await ctx.answerCbQuery('Сервер не найден');
    return;
  }

  const buttons: any[] = [];

  if (server.rack) {
    buttons.push([Markup.button.callback(`🗑️ Стойка: ${server.rack}`, `del_rack_${serverId}`)]);
  }

  server.ports.forEach((port: any) => {
    let label = `${port.category} → ${port.portNumber}`;
    if (port.switchName) {
      label += ` → ${port.switchName}`;
    }
    if (port.socketNumber) {
      label += ` (${port.socketNumber})`;
    }
    if (port.isMcLag) {
      label += ' MC-LAG';
    }
    buttons.push([Markup.button.callback(`🗑️ ${label}`, `del_port_${port.id}`)]);
  });

  server.tasks.forEach((task: any) => {
    const shortUrl = task.url.length > 30 ? task.url.substring(0, 30) + '...' : task.url;
    buttons.push([Markup.button.callback(`🗑️ ${shortUrl}`, `del_task_${task.id}`)]);
  });

  buttons.push([Markup.button.callback('← Назад', `back_${serverId}`)]);

  await ctx.answerCbQuery();
  await ctx.editMessageText('Что удалить?', Markup.inlineKeyboard(buttons));
});

bot.action(/del_rack_(.+)/, async (ctx) => {
  const serverId = ctx.match[1];
  const userId = ctx.from.id.toString();

  if (!await hasAccess(userId, serverId)) {
    await ctx.answerCbQuery('Нет доступа');
    return;
  }

  await prisma.server.update({
    where: { id: serverId },
    data: { rack: null }
  });

  await ctx.answerCbQuery('Стойка удалена');
  await ctx.editMessageText('Стойка удалена');
});

bot.action(/del_port_(.+)/, async (ctx) => {
  const portId = ctx.match[1];

  await prisma.port.delete({ where: { id: portId } });

  await ctx.answerCbQuery('Порт удалён');
  await ctx.editMessageText('Порт удалён');
});

bot.action(/del_task_(.+)/, async (ctx) => {
  const taskId = ctx.match[1];

  await prisma.task.delete({ where: { id: taskId } });

  await ctx.answerCbQuery('Задача удалена');
  await ctx.editMessageText('Задача удалена');
});

bot.action(/back_(.+)/, async (ctx) => {
  const serverId = ctx.match[1];

  const server = await prisma.server.findUnique({
    where: { id: serverId },
    include: { ports: true, tasks: true }
  });

  if (!server) {
    await ctx.answerCbQuery('Сервер не найден');
    return;
  }

  await ctx.answerCbQuery();
  await ctx.editMessageText('Обновлено');
  await sendServerInfo(ctx, server);
});


bot.command(/start (.+)/, async (ctx) => {
  const token = ctx.match[1];
  const ownerId = shareTokens.get(token);

  if (!ownerId) {
    await ctx.reply('Неверная ссылка или она устарела', getMainMenu());
    return;
  }

  const userId = ctx.from.id.toString();

  if (ownerId === userId) {
    await ctx.reply('Это твоя собственная ссылка', getMainMenu());
    return;
  }

  // Проверяем, есть ли уже партнёрство
  const existingPartnership = await prisma.partnership.findFirst({
    where: {
      ownerId: ownerId,
      partnerId: userId
    }
  });

  if (existingPartnership) {
    await ctx.reply('У тебя уже есть доступ ко всем серверам этого пользователя', getMainMenu());
    return;
  }

  // Создаём партнёрство
  await prisma.partnership.create({
    data: {
      ownerId: ownerId,
      partnerId: userId
    }
  });

  shareTokens.delete(token);

  await ctx.reply(
    'Доступ получен! Теперь ты можешь редактировать ВСЕ серверы этого пользователя.',
    getMainMenu()
  );
});

bot.action(/add_rack_(.+)/, async (ctx) => {
  const serverId = ctx.match[1];
  const userId = ctx.from.id.toString();

  if (!await hasAccess(userId, serverId)) {
    await ctx.answerCbQuery('Нет доступа');
    return;
  }

  const session = getSession(ctx.from.id);
  session.awaitingRack = { serverId };

  await ctx.answerCbQuery();
  await ctx.reply('Введи номер стойки:');
});

bot.action(/add_serial_(.+)/, async (ctx) => {
  const serverId = ctx.match[1];
  const userId = ctx.from.id.toString();

  if (!await hasAccess(userId, serverId)) {
    await ctx.answerCbQuery('Нет доступа');
    return;
  }

  const session = getSession(ctx.from.id);
  session.awaitingSerialNumber = { serverId };

  await ctx.answerCbQuery();
  await ctx.reply('Введи серийный номер:');
});

bot.action(/add_ip_(.+)/, async (ctx) => {
  const serverId = ctx.match[1];
  const userId = ctx.from.id.toString();

  if (!await hasAccess(userId, serverId)) {
    await ctx.answerCbQuery('Нет доступа');
    return;
  }

  const session = getSession(ctx.from.id);
  session.awaitingIp = { serverId };

  await ctx.answerCbQuery();
  await ctx.reply('Введи IP адрес:');
});

bot.action(/add_port_(.+)/, async (ctx) => {
  const serverId = ctx.match[1];
  const userId = ctx.from.id.toString();

  if (!await hasAccess(userId, serverId)) {
    await ctx.answerCbQuery('Нет доступа');
    return;
  }

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('Интернет', `portcat_internet_${serverId}`)],
    [Markup.button.callback('Локалка', `portcat_local_${serverId}`)],
    [Markup.button.callback('Оптика', `portcat_optics_${serverId}`)],
    [Markup.button.callback('Своё название', `portcat_custom_${serverId}`)]
  ]);

  await ctx.answerCbQuery();
  await ctx.reply('Выбери категорию порта:', keyboard);
});

bot.action(/portcat_(.+)_(.+)/, async (ctx) => {
  const category = ctx.match[1];
  const serverId = ctx.match[2];
  const userId = ctx.from.id.toString();

  if (!await hasAccess(userId, serverId)) {
    await ctx.answerCbQuery('Нет доступа');
    return;
  }

  const session = getSession(ctx.from.id);

  await ctx.answerCbQuery();

  if (category === 'custom') {
    session.awaitingPortNumber = { serverId, category: 'custom' };
    await ctx.reply('Введи своё название категории порта:');
  } else {
    const categoryName = category === 'internet' ? 'интернет' :
                         category === 'local' ? 'локалка' : 'оптика';
    session.awaitingPortNumber = { serverId, category: categoryName };
    await ctx.reply('Введи номер порта:');
  }
});

bot.action(/toggle_mclag_(.+)/, async (ctx) => {
  const portId = ctx.match[1];
  const userId = ctx.from.id.toString();

  const port = await prisma.port.findUnique({
    where: { id: portId },
    include: { server: true }
  });

  if (!port || !await hasAccess(userId, port.serverId)) {
    await ctx.answerCbQuery('Нет доступа');
    return;
  }

  await prisma.port.update({
    where: { id: portId },
    data: { isMcLag: !port.isMcLag }
  });

  const server = await prisma.server.findUnique({
    where: { id: port.serverId },
    include: { ports: true, tasks: true }
  });

  await ctx.answerCbQuery(port.isMcLag ? 'MC-LAG выключен' : 'MC-LAG включен');
  await ctx.editMessageText('Обновлено');
  if (server) await sendServerInfo(ctx, server);
});

bot.action(/add_socket_(.+)/, async (ctx) => {
  const serverId = ctx.match[1];
  const userId = ctx.from.id.toString();

  if (!await hasAccess(userId, serverId)) {
    await ctx.answerCbQuery('Нет доступа');
    return;
  }

  const server = await prisma.server.findUnique({
    where: { id: serverId },
    include: { ports: true }
  });

  if (!server || server.ports.length === 0) {
    await ctx.answerCbQuery('Сначала добавь порт');
    return;
  }

  const buttons = server.ports.map((port: any) => {
    const label = `${port.category} → ${port.portNumber}${port.switchName ? ` → ${port.switchName}` : ''}`;
    return [Markup.button.callback(label, `setsocket_${port.id}`)];
  });

  await ctx.answerCbQuery();
  await ctx.reply('Выбери порт для добавления розетки:', Markup.inlineKeyboard(buttons));
});

bot.action(/setsocket_(.+)/, async (ctx) => {
  const portId = ctx.match[1];
  const userId = ctx.from.id.toString();

  const port = await prisma.port.findUnique({
    where: { id: portId },
    include: { server: true }
  });

  if (!port || !await hasAccess(userId, port.serverId)) {
    await ctx.answerCbQuery('Нет доступа');
    return;
  }

  const session = getSession(ctx.from.id);
  session.awaitingSocket = { serverId: port.serverId, portId };

  await ctx.answerCbQuery();
  await ctx.reply('Введи номер розетки:');
});

bot.action(/manage_ports_(.+)/, async (ctx) => {
  const serverId = ctx.match[1];
  const userId = ctx.from.id.toString();

  if (!await hasAccess(userId, serverId)) {
    await ctx.answerCbQuery('Нет доступа');
    return;
  }

  const server = await prisma.server.findUnique({
    where: { id: serverId },
    include: { ports: true }
  });

  if (!server || server.ports.length === 0) {
    await ctx.answerCbQuery('Нет портов');
    return;
  }

  const buttons: any[] = [];

  server.ports.forEach((port: any) => {
    const mclagIcon = port.isMcLag ? '✅' : '⬜';
    const label = `${port.category} → ${port.portNumber}`;
    buttons.push([
      Markup.button.callback(`${mclagIcon} ${label}`, `toggle_mclag_${port.id}`),
      Markup.button.callback('🗑️', `del_port_${port.id}`)
    ]);
  });

  buttons.push([Markup.button.callback('← Назад', `back_${serverId}`)]);

  await ctx.answerCbQuery();
  await ctx.editMessageText('Нажми на порт для переключения MC-LAG:', Markup.inlineKeyboard(buttons));
});

bot.action(/add_task_(.+)/, async (ctx) => {
  const serverId = ctx.match[1];
  const userId = ctx.from.id.toString();

  if (!await hasAccess(userId, serverId)) {
    await ctx.answerCbQuery('Нет доступа');
    return;
  }

  const session = getSession(ctx.from.id);
  session.awaitingTask = { serverId };

  await ctx.answerCbQuery();
  await ctx.reply('Отправь ссылку на задачу:');
});

bot.action(/delete_(.+)/, async (ctx) => {
  const serverId = ctx.match[1];
  const userId = ctx.from.id.toString();

  const server = await prisma.server.findUnique({ where: { id: serverId } });

  if (!server || server.ownerId !== userId) {
    await ctx.answerCbQuery('Только владелец может удалить');
    return;
  }

  await prisma.server.delete({ where: { id: serverId } });

  await ctx.answerCbQuery('Удалено');
  await ctx.editMessageText('Сервер удалён');
});

bot.on('text', async (ctx) => {
  const session = getSession(ctx.from.id);
  const text = ctx.message.text;
  const userId = ctx.from.id.toString();

  if (session.awaitingServerName) {
    const category = session.awaitingServerName.category;
    let serverName = text;

    if (category !== 'custom') {
      serverName = `${category} ${text}`;
    }

    const server = await prisma.server.create({
      data: {
        name: serverName,
        ownerId: userId,
      },
      include: { ports: true, tasks: true }
    });

    clearSession(ctx.from.id);
    await ctx.reply(`Сервер "${serverName}" добавлен`, getMainMenu());
    await sendServerInfo(ctx, server);
    return;
  }

  if (session.awaitingRack) {
    if (!await hasAccess(userId, session.awaitingRack.serverId)) {
      clearSession(ctx.from.id);
      await ctx.reply('Нет доступа', getMainMenu());
      return;
    }

    const server = await prisma.server.update({
      where: { id: session.awaitingRack.serverId },
      data: { rack: text },
      include: { ports: true, tasks: true }
    });

    clearSession(ctx.from.id);
    await ctx.reply(`Стойка "${text}" добавлена`, getMainMenu());
    await sendServerInfo(ctx, server);
    return;
  }

  if (session.awaitingSerialNumber) {
    if (!await hasAccess(userId, session.awaitingSerialNumber.serverId)) {
      clearSession(ctx.from.id);
      await ctx.reply('Нет доступа', getMainMenu());
      return;
    }

    const server = await prisma.server.update({
      where: { id: session.awaitingSerialNumber.serverId },
      data: { serialNumber: text },
      include: { ports: true, tasks: true }
    });

    clearSession(ctx.from.id);
    await ctx.reply(`Серийник "${text}" добавлен`, getMainMenu());
    await sendServerInfo(ctx, server);
    return;
  }

  if (session.awaitingIp) {
    if (!await hasAccess(userId, session.awaitingIp.serverId)) {
      clearSession(ctx.from.id);
      await ctx.reply('Нет доступа', getMainMenu());
      return;
    }

    const server = await prisma.server.update({
      where: { id: session.awaitingIp.serverId },
      data: { ip: text },
      include: { ports: true, tasks: true }
    });

    clearSession(ctx.from.id);
    await ctx.reply(`IP "${text}" добавлен`, getMainMenu());
    await sendServerInfo(ctx, server);
    return;
  }

  if (session.awaitingPortNumber) {
    if (!await hasAccess(userId, session.awaitingPortNumber.serverId)) {
      clearSession(ctx.from.id);
      await ctx.reply('Нет доступа', getMainMenu());
      return;
    }

    const category = session.awaitingPortNumber.category;

    if (category === 'custom') {
      // Если категория custom, текст - это название категории, нужно запросить номер
      session.awaitingPortNumber = {
        serverId: session.awaitingPortNumber.serverId,
        category: text  // Сохраняем введённое название как категорию
      };
      await ctx.reply('Введи номер порта:');
      return;
    } else {
      // Для стандартных категорий текст - это номер порта
      session.awaitingSwitch = {
        serverId: session.awaitingPortNumber.serverId,
        category,
        portNumber: text
      };
      delete session.awaitingPortNumber;
      await ctx.reply('Введи название свитча (или "-" чтобы пропустить):');
      return;
    }
  }

  if (session.awaitingSwitch) {
    if (!await hasAccess(userId, session.awaitingSwitch.serverId)) {
      clearSession(ctx.from.id);
      await ctx.reply('Нет доступа', getMainMenu());
      return;
    }

    const switchName = text === '-' ? null : text;

    await prisma.port.create({
      data: {
        category: session.awaitingSwitch.category,
        portNumber: session.awaitingSwitch.portNumber,
        switchName,
        socketNumber: null,
        isMcLag: false,
        serverId: session.awaitingSwitch.serverId
      }
    });

    const server = await prisma.server.findUnique({
      where: { id: session.awaitingSwitch.serverId },
      include: { ports: true, tasks: true }
    });

    clearSession(ctx.from.id);
    await ctx.reply('Порт добавлен', getMainMenu());
    if (server) await sendServerInfo(ctx, server);
    return;
  }

  if (session.awaitingSocket) {
    if (!await hasAccess(userId, session.awaitingSocket.serverId)) {
      clearSession(ctx.from.id);
      await ctx.reply('Нет доступа', getMainMenu());
      return;
    }

    await prisma.port.update({
      where: { id: session.awaitingSocket.portId },
      data: { socketNumber: text }
    });

    const server = await prisma.server.findUnique({
      where: { id: session.awaitingSocket.serverId },
      include: { ports: true, tasks: true }
    });

    clearSession(ctx.from.id);
    await ctx.reply('Розетка добавлена', getMainMenu());
    if (server) await sendServerInfo(ctx, server);
    return;
  }

  if (session.awaitingTask) {
    if (!await hasAccess(userId, session.awaitingTask.serverId)) {
      clearSession(ctx.from.id);
      await ctx.reply('Нет доступа', getMainMenu());
      return;
    }

    await prisma.task.create({
      data: {
        url: text,
        serverId: session.awaitingTask.serverId
      }
    });

    const server = await prisma.server.findUnique({
      where: { id: session.awaitingTask.serverId },
      include: { ports: true, tasks: true }
    });

    clearSession(ctx.from.id);
    await ctx.reply('Задача добавлена', getMainMenu());
    if (server) await sendServerInfo(ctx, server);
    return;
  }
});

cron.schedule('0 0 * * *', async () => {
  console.log('Чистка старых данных...');

  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);

  await prisma.server.deleteMany({
    where: { createdAt: { lt: yesterday } }
  });

  console.log('Готово');
});

bot.catch((err, ctx) => {
  console.error('Ошибка:', err);
  ctx.reply('Что-то пошло не так. Попробуй ещё раз.');
});

async function main() {
  try {
    await prisma.$connect();
    console.log('База подключена');

    console.log('Запускаем бота...');
    console.log('Токен:', process.env.BOT_TOKEN?.substring(0, 10) + '...');

    await bot.launch({
      dropPendingUpdates: true
    });

    console.log('Бот запущен!');

    process.once('SIGINT', () => {
      console.log('Остановка бота...');
      bot.stop('SIGINT');
      prisma.$disconnect();
    });
    process.once('SIGTERM', () => {
      bot.stop('SIGTERM');
      prisma.$disconnect();
    });
  } catch (err: any) {
    console.error('Ошибка запуска:');
    console.error(err.message || err);
    console.error(err.stack);
    process.exit(1);
  }
}

main();
