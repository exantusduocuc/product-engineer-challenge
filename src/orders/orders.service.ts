import { Injectable, NotFoundException, BadRequestException, Inject } from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Order, OrderStatus } from './order.entity';
import { OrderItem } from './order-item.entity';
import { Product } from '../products/product.entity';
import { CreateOrderDto } from './dto/create-order.dto';
import { UsersService } from '../users/users.service';
import { ProductsService } from '../products/products.service';

const paymentService = {
  async processPayment(orderId: number, amount: number): Promise<{ success: boolean; transactionId: string }> {
    await new Promise(resolve => setTimeout(resolve, 100));
    
    if (Math.random() < 0.1) {
      throw new Error('Payment service unavailable');
    }
    
    return { success: true, transactionId: `TXN-${Date.now()}` };
  }
};

@Injectable()
export class OrdersService {
  // Bounded retries + exponential backoff replace the previous unbounded
  // 1000-attempt / fixed-100ms-delay loop, which could block a single
  // request for close to two minutes on a bad streak (see
  // INVESTIGATION.md issue #1). Trade-off: a circuit breaker (tracking
  // failures across requests and short-circuiting calls to the payment
  // service for a cooldown period) would be a more robust long-term fix,
  // but it introduces new shared state/architecture that isn't part of
  // fixing this bug's root cause, so it's left out of scope here.
  private readonly maxPaymentRetries = 3;
  private readonly baseRetryDelayMs = 100;

  constructor(
    @InjectRepository(Order)
    private ordersRepository: Repository<Order>,
    @InjectDataSource()
    private dataSource: DataSource,
    private usersService: UsersService,
    private productsService: ProductsService,
    @Inject(CACHE_MANAGER)
    private cacheManager: Cache,
  ) {}

  async findAll(): Promise<Order[]> {
    return this.ordersRepository.find({ 
      relations: ['user', 'items', 'items.product'] 
    });
  }

  async findOne(id: number): Promise<Order> {
    const order = await this.ordersRepository.findOne({ 
      where: { id },
      relations: ['user', 'items', 'items.product'],
    });
    if (!order) {
      throw new NotFoundException(`Order #${id} not found`);
    }
    return order;
  }

  async findByUser(userId: number): Promise<Order[]> {
    return this.ordersRepository.find({ 
      where: { userId },
      relations: ['items', 'items.product'],
    });
  }

  async create(createOrderDto: CreateOrderDto): Promise<Order> {
    const user = await this.usersService.findOne(createOrderDto.userId);

    // The order row, its items, and every stock deduction happen inside one
    // DB transaction. If any item fails (e.g. insufficient stock), everything
    // rolls back instead of leaving a PENDING order with only some of its
    // items persisted (part of the "data inconsistent or missing" symptom).
    const savedOrderId = await this.dataSource.transaction(async (manager) => {
      const order = manager.create(Order, {
        userId: user.id,
        status: OrderStatus.PENDING,
      });
      const savedOrder = await manager.save(order);

      let total = 0;
      for (const itemDto of createOrderDto.items) {
        const product = await manager.findOne(Product, { where: { id: itemDto.productId } });
        if (!product) {
          throw new NotFoundException(`Product #${itemDto.productId} not found`);
        }

        // Atomic, conditional decrement: the `stock >= :quantity` check runs
        // in the same UPDATE as the decrement, at the database level, so two
        // concurrent orders can no longer both read the same stock value and
        // both "pass" the check before either writes back (the lost-update
        // race confirmed in INVESTIGATION.md issue #3 — 10 concurrent orders
        // of 3 units each against a stock of 30 all "succeeded", but stock
        // only dropped by 3 because every request computed its new value
        // from the same stale read).
        const updateResult = await manager
          .createQueryBuilder()
          .update(Product)
          .set({ stock: () => 'stock - :quantity' })
          .where('id = :id AND stock >= :quantity', { id: product.id, quantity: itemDto.quantity })
          .execute();

        if (updateResult.affected === 0) {
          throw new BadRequestException(`Not enough stock for ${product.name}`);
        }

        const orderItem = manager.create(OrderItem, {
          orderId: savedOrder.id,
          productId: product.id,
          quantity: itemDto.quantity,
          price: product.price,
        });
        await manager.save(orderItem);
        total += Number(product.price) * itemDto.quantity;
      }

      savedOrder.total = total;
      await manager.save(savedOrder);

      return savedOrder.id;
    });

    return this.findOne(savedOrderId);
  }

  async updateStatus(id: number, status: OrderStatus): Promise<Order> {
    const order = await this.findOne(id);
    order.status = status;
    return this.ordersRepository.save(order);
  }

  async processPayment(orderId: number): Promise<{ success: boolean; transactionId: string }> {
    const order = await this.findOne(orderId);
    
    let lastError: Error;
    for (let attempt = 0; attempt < this.maxPaymentRetries; attempt++) {
      try {
        const result = await paymentService.processPayment(orderId, Number(order.total));
        
        if (result.success) {
          order.status = OrderStatus.CONFIRMED;
          await this.ordersRepository.save(order);
          return result;
        }
      } catch (error) {
        lastError = error;
        if (attempt < this.maxPaymentRetries - 1) {
          // Exponential backoff with jitter instead of a fixed 100ms wait, so
          // retries don't hammer the payment service in lockstep and the
          // delay grows if failures persist.
          const backoffMs = this.baseRetryDelayMs * 2 ** attempt + Math.random() * this.baseRetryDelayMs;
          await new Promise(resolve => setTimeout(resolve, backoffMs));
        }
      }
    }
    
    throw lastError!;
  }

  async cancel(id: number): Promise<Order> {
    return this.dataSource.transaction(async (manager) => {
      const order = await manager.findOne(Order, {
        where: { id },
        relations: ['items'],
      });
      if (!order) {
        throw new NotFoundException(`Order #${id} not found`);
      }
      if (order.status !== OrderStatus.PENDING) {
        throw new BadRequestException('Only pending orders can be cancelled');
      }

      for (const item of order.items) {
        // Atomic increment mirrors the atomic decrement in create(), so
        // restocking stays correct even under concurrent cancellations.
        await manager.increment(Product, { id: item.productId }, 'stock', item.quantity);
      }

      order.status = OrderStatus.CANCELLED;
      return manager.save(order);
    });
  }

  async getOrderWithFullDetails(id: number): Promise<Order> {
    const order = await this.ordersRepository.findOne({
      where: { id },
      relations: ['user', 'items', 'items.product', 'items.product.category'],
    });
    
    if (!order) {
      throw new NotFoundException(`Order #${id} not found`);
    }

    // Previously this built `enriched.user.latestOrder = enriched` (a
    // self-reference) and ran it through JSON.parse(JSON.stringify(...)),
    // which always threw "Converting circular structure to JSON" — this
    // endpoint could never succeed (INVESTIGATION.md issue #2). The
    // relations already loaded above are exactly the "full details" this
    // endpoint promises, so returning the order as-is is both correct and
    // simpler.
    return order;
  }
}
