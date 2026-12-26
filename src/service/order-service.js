import { prismaClient } from "../app/database.js";
import { ResponseError } from "../error/response-error.js";
import { snap, coreApi } from "../utils/midtransClient.js";
import { connectionRabbitMQ } from "../utils/rabbitMq.js";
import { sendTelegramNotification } from "../utils/telegram.js";
import { sendTelegramBotNotification } from "../utils/telegramUsingFetch.js";
import { createOrderValidation } from "../validation/order-validation.js";
import { validate } from "../validation/validation.js";
import crypto from "crypto";

function resolveExistingCheckout(existingOrder) {
  if (
    existingOrder &&
    existingOrder.status === "PENDING" &&
    existingOrder.snap_token &&
    existingOrder.snap_redirect_url &&
    existingOrder.checkout_state === "READY"
  ) {
    return {
      orderId: existingOrder.id,
      snapToken: existingOrder.snap_token,
      redirectUrl: existingOrder.snap_redirect_url,
      totalAmount: existingOrder.total_amount,
    };
  }

  if (
    existingOrder &&
    existingOrder.status === "PENDING" &&
    existingOrder.checkout_state === "UNKNOWN"
  ) {
    throw new ResponseError(
      409,
      "Payment link creation result is uncertain and requires verification",
    );
  }

  if (
    existingOrder &&
    existingOrder.status === "PENDING" &&
    existingOrder.checkout_state === "CREATING"
  ) {
    throw new ResponseError(409, "Checkout is still being processed");
  }

  if (
    existingOrder &&
    existingOrder.status === "PENDING" &&
    existingOrder.checkout_state === "REJECTED"
  ) {
    throw new ResponseError(
      409,
      "Checkout was rejected by payment gateway, please retry with a new Idempotency-Key",
    );
  }

  if (existingOrder) {
    throw new ResponseError(409, "Checkout key already in use");
  }
}

const checkOutFromCart = async (req) => {
  const userId = parseInt(req.user.id);
  const checkoutKey = req.header("Idempotency-Key");

  if (!checkoutKey) {
    throw new ResponseError(400, "Idempotency-Key header is required");
  }

  const existingOrder = await prismaClient.order.findFirst({
    where: {
      user_id: userId,
      checkout_key: checkoutKey,
    },
  });

  if (existingOrder) {
    return resolveExistingCheckout(existingOrder);
  }

  // Disini dimulainya alur jika order tidak ada ya?
  // lalu di cek juga cartnya ada atau tidak kan
  const cart = await prismaClient.cart.findFirst({
    where: {
      user_id: userId,
    },
    include: {
      cartItems: {
        include: {
          product: true,
        },
      },
    },
  });

  // ini jika cart tidak ada
  if (!cart) {
    throw new ResponseError(404, "Cart not found");
  }

  // ini jika kart kosong
  if (cart.cartItems.length < 1) {
    throw new ResponseError(404, "Item not found");
  }

  let totalAmount = 0;
  const orderItemsData = [];

  // ini penghitungan total dan menyusun order items kan ya
  for (const item of cart.cartItems) {
    if (item.product.stock < item.quantity) {
      throw new ResponseError(
        400,
        `Insufficient stock for product ${item.product.name}`,
      );
    }

    const subTotal = item.product.price * item.quantity;
    totalAmount += subTotal;

    orderItemsData.push({
      product_id: item.product.id,
      quantity: item.quantity,
      price: item.product.price,
    });
  }

  let order;

  try {
    // ini proses membuat order
    order = await prismaClient.order.create({
      data: {
        user_id: userId,
        total_amount: totalAmount,
        status: "PENDING",
        checkout_state: "CREATING",
        orderItems: {
          create: orderItemsData,
        },
        checkout_key: checkoutKey,
      },
      include: {
        user: true,
      },
    });
  } catch (error) {
    // ini jika error P2002
    if (error.code === "P2002") {
      order = await prismaClient.order.findFirst({
        where: {
          user_id: userId,
          checkout_key: checkoutKey,
        },
      });

      if (order) {
        return resolveExistingCheckout(order);
      }

      throw new ResponseError(409, "Checkout already in progress");
    }

    throw error;
  }

  // ini setelah create order berhasil
  const parameter = {
    transaction_details: {
      order_id: order.id,
      gross_amount: order.total_amount,
    },
    customer_details: {
      first_name: order.user.name,
      email: order.user.email,
      phone: order.user.phone_number,
    },
  };

  let transaction, redirectUrl, snapToken;
  try {
    transaction = await snap.createTransaction(parameter);
    redirectUrl = transaction.redirect_url;
    snapToken = transaction.token;
  } catch (error) {
    const statusCode = Number(error?.httpStatusCode);
    const rejectedStatusCode = [400, 401, 402, 403, 404];

    const checkout_state = rejectedStatusCode.includes(statusCode)
      ? "REJECTED"
      : "UNKNOWN";

    await prismaClient.order.update({
      where: {
        id: order.id,
      },
      data: {
        checkout_state: checkout_state,
      },
    });
    throw error;
  }

  await prismaClient.order.update({
    where: {
      id: order.id,
    },
    data: {
      snap_token: snapToken,
      snap_redirect_url: redirectUrl,
      checkout_state: "READY",
    },
  });

  await prismaClient.cartItem.deleteMany({
    where: {
      cart_id: cart.id,
    },
  });

  return {
    orderId: order.id,
    snapToken: snapToken,
    totalAmount: order.total_amount,
    redirectUrl: redirectUrl,
  };
};

const createOrder = async (user, req) => {
  const orderValidate = validate(createOrderValidation, req);

  let totalAmount = 0;
  const orderItemsData = [];

  for (const item of orderValidate.items) {
    const product = await prismaClient.product.findUnique({
      where: {
        id: item.product_id,
      },
    });

    if (!product) {
      throw new ResponseError(404, "Product not found");
    }

    if (product.stock < item.quantity) {
      throw new ResponseError(
        400,
        `Insufficient stock for product ${product.name}`,
      );
    }

    const subTotal = product.price * item.quantity;
    totalAmount += subTotal;

    orderItemsData.push({
      product_id: product.id,
      quantity: item.quantity,
      price: product.price,
    });
  }

  const order = await prismaClient.order.create({
    data: {
      user_id: user.id,
      total_amount: totalAmount,
      status: "PENDING",
      orderItems: {
        create: orderItemsData,
      },
    },
    include: {
      user: true,
    },
  });

  const parameter = {
    transaction_details: {
      order_id: order.id,
      gross_amount: order.total_amount,
    },
    customer_details: {
      first_name: order.user.name,
      email: order.user.email,
      phone: order.user.phone_number,
    },
    // item_details: orderItemsData.map((item) => ({
    //   id: item.product_id,
    //   price: item.price,
    //   quantity: item.quantity,
    //   name: item.product.name
    // }))
  };

  const transaction = await snap.createTransaction(parameter);
  const redirectUrl = transaction.redirect_url;
  const snapToken = transaction.token;
  return {
    orderId: order.id,
    snapToken: snapToken,
    totalAmount: order.total_amount,
    redirectUrl: redirectUrl,
  };
};

const handleWebhook = async (notificationPayload) => {
  // 1. Ambil order_id dari payload
  console.log(notificationPayload);

  const orderId = parseInt(notificationPayload.order_id);

  if (!orderId) {
    throw new ResponseError(400, "Invalid payload (Order ID missing)");
  }
  // 2. Tanya status transaksi langsung ke Midtrans API (seperti oc.CoreAPIClient.CheckTransaction)
  let transactionStatusResponse;
  try {
    transactionStatusResponse = await coreApi.transaction.status(orderId);
  } catch (error) {
    throw new ResponseError(500, "Failed to verify transaction from Midtrans");
  }
  const transactionStatus = transactionStatusResponse.transaction_status;

  const fraudStatus = transactionStatusResponse.fraud_status;

  const isPaymentSuccess =
    transactionStatus === "settlement" ||
    (transactionStatus === "capture" && fraudStatus === "accept");

  // 3. Jika transaksi berhasil (capture / settlement)
  if (isPaymentSuccess) {
    // Update status order jadi SUCCESS
    const order = await prismaClient.$transaction(async (tx) => {
      const orderStatus = await tx.order.updateMany({
        where: { id: orderId, status: "PENDING" },
        data: { status: "SUCCESS" },
      });

      if (orderStatus.count === 0) {
        return null;
      }

      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: { orderItems: true, user: true },
      });

      for (const item of order.orderItems) {
        const updateProduct = await tx.product.updateMany({
          where: {
            id: item.product_id,
            stock: { gte: item.quantity },
          },
          data: {
            stock: { decrement: item.quantity },
          },
        });

        if (updateProduct.count === 0) {
          throw new ResponseError(
            409,
            `Insufficient stock while finalizing order #${orderId}`,
          );
        }
      }

      return order;
    });

    if (!order) {
      return null;
    }

    const message = `
🎉 <b>PESANAN BARU BERHASIL DIBAYAR! (Via Lib NPM)</b> 🎉
<b>Order ID:</b> #${order.id}
<b>Pelanggan:</b> ${order.user.name} (${order.user.email})
<b>Total Pendapatan:</b> Rp. ${order.total_amount}
<b>Status:</b> SUCCESS / LUNAS
Silakan cek dashboard backend Anda.
`;
    // Kirim diam-diam tanpa di await agar webhook Midtrans tidak tertunda
    const channel = await connectionRabbitMQ();
    await channel.assertQueue("telegram-notifications", { durable: true });
    channel.sendToQueue("telegram-notifications", Buffer.from(message), {
      persistent: true,
    });
    // sendTelegramBotNotification(message);

    // 4. Jika transaksi gagal / batal / kedaluwarsa (deny / expire / cancel)
  } else if (
    transactionStatus === "deny" ||
    transactionStatus === "expire" ||
    transactionStatus === "cancel"
  ) {
    // Update status order jadi CANCEL
    await prismaClient.order.updateMany({
      where: { id: orderId, status: "PENDING" },
      data: { status: "CANCEL" },
    });
  }
};

const getOrder = async () => {
  const orders = await prismaClient.order.findMany({
    include: {
      user: true,
      orderItems: true,
    },
  });
  return orders;
};

const getOrderHistory = async (req) => {
  const userId = parseInt(req.user.id);

  const result = await prismaClient.order.findMany({
    where: {
      user_id: userId,
    },
    include: {
      orderItems: {
        include: {
          product: {
            include: {
              images: true,
            },
          },
        },
      },
    },
  });

  return result;
};

export default {
  createOrder,
  handleWebhook,
  getOrder,
  checkOutFromCart,
  getOrderHistory,
};
