import { Injectable, NotFoundException, Inject } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Product } from './product.entity';
import { Category } from './category.entity';
import { CreateProductDto, CreateCategoryDto } from './dto/create-product.dto';

@Injectable()
export class ProductsService {
  constructor(
    @InjectRepository(Product)
    private productsRepository: Repository<Product>,
    @InjectRepository(Category)
    private categoriesRepository: Repository<Category>,
    @Inject(CACHE_MANAGER)
    private cacheManager: Cache,
  ) {}

  async findAll(): Promise<Product[]> {
    return this.productsRepository.find({ relations: ['category'] });
  }

  async findOne(id: number): Promise<Product> {
    const product = await this.productsRepository.findOne({ 
      where: { id },
      relations: ['category'],
    });
    if (!product) {
      throw new NotFoundException(`Product #${id} not found`);
    }
    return product;
  }

  async create(createProductDto: CreateProductDto): Promise<Product> {
    // A categoryId that doesn't exist passed DTO validation (it's just an
    // integer) and then crashed with a raw foreign-key-violation error from
    // Postgres on save() — checking existence first gives a clear 404
    // instead (INVESTIGATION.md issue #11).
    if (createProductDto.categoryId !== undefined) {
      await this.findCategory(createProductDto.categoryId);
    }
    const product = this.productsRepository.create(createProductDto);
    const saved = await this.productsRepository.save(product);
    // Search results are cached per-query now (issue #4 fix), but nothing
    // ever invalidated them when the catalog changed — a search that
    // returned [] before this product existed would keep returning [] for
    // up to 60s after it was created (INVESTIGATION.md issue #13). There's
    // no per-query key tracking, so clearing the whole cache is the simplest
    // correct fix; the only other cached data (users) just gets a harmless
    // extra cache miss.
    await this.cacheManager.clear();
    return saved;
  }

  async remove(id: number): Promise<void> {
    const product = await this.findOne(id);
    await this.productsRepository.remove(product);
    await this.cacheManager.clear();
  }

  async searchProducts(query: string): Promise<Product[]> {
    // Cache key must include the query itself — a fixed key made every
    // search share one cached result regardless of what was searched
    // (INVESTIGATION.md issue #4: searching "backpack" right after "mouse"
    // returned the "mouse" results, and vice versa).
    const cacheKey = `product-search:${query.toLowerCase()}`;
    const cached = await this.cacheManager.get<Product[]>(cacheKey);
    if (cached) {
      return cached;
    }

    const products = await this.productsRepository.find();
    const results = products.filter(p => 
      p.name.toLowerCase().includes(query.toLowerCase()) ||
      (p.description || '').toLowerCase().includes(query.toLowerCase())
    );

    await this.cacheManager.set(cacheKey, results, 60000);
    return results;
  }

  async findAllCategories(): Promise<Category[]> {
    return this.categoriesRepository.find({ relations: ['parent', 'children'] });
  }

  async findCategory(id: number): Promise<Category> {
    const category = await this.categoriesRepository.findOne({
      where: { id },
      relations: ['parent', 'children', 'products'],
    });
    if (!category) {
      throw new NotFoundException(`Category #${id} not found`);
    }
    return category;
  }

  async createCategory(dto: CreateCategoryDto): Promise<Category> {
    // Same issue as categoryId on products: a non-existent parentId passed
    // DTO validation and crashed with a raw foreign-key-violation error on
    // save() instead of a clear 404 (INVESTIGATION.md issue #11).
    if (dto.parentId !== undefined) {
      await this.findCategory(dto.parentId);
    }
    const category = this.categoriesRepository.create(dto);
    return this.categoriesRepository.save(category);
  }

  async getCategoryTree(categoryId: number): Promise<any> {
    const category = await this.findCategory(categoryId);
    return {
      id: category.id,
      name: category.name,
      parent: await this.buildAncestorChain(category.parentId),
      children: await this.buildDescendantTree(category.id),
    };
  }

  // Walks upward one `parentId` at a time via an explicit query per level,
  // instead of recursing into `category.parent.parent` — that relation was
  // only ever eager-loaded one level deep, so it crashed with a TypeError
  // for any category with 2+ levels of ancestors (INVESTIGATION.md issue #5).
  private async buildAncestorChain(parentId: number | null): Promise<any> {
    if (!parentId) {
      return undefined;
    }
    const parent = await this.categoriesRepository.findOne({ where: { id: parentId } });
    if (!parent) {
      return undefined;
    }
    return {
      id: parent.id,
      name: parent.name,
      parent: await this.buildAncestorChain(parent.parentId),
    };
  }

  // Same underlying issue on the way down: `category.children` was only
  // ever eager-loaded one level deep, so deeper descendants were silently
  // missing. Loading each level with its own explicit query fixes that.
  private async buildDescendantTree(categoryId: number): Promise<any[]> {
    const children = await this.categoriesRepository.find({ where: { parentId: categoryId } });
    return Promise.all(
      children.map(async (child) => ({
        id: child.id,
        name: child.name,
        children: await this.buildDescendantTree(child.id),
      })),
    );
  }

  async processProductBatch(
    productIds: number[],
  ): Promise<{ success: boolean; processed: number; failed: { id: number; error: string }[] }> {
    let processed = 0;
    // Each failure is captured with its product id and reason instead of a
    // generic console.log, and `success` now reflects whether anything
    // actually failed — previously the response always said `success: true`
    // even when every single id failed (INVESTIGATION.md issue #6).
    const failed: { id: number; error: string }[] = [];

    for (const id of productIds) {
      try {
        const product = await this.findOne(id);
        product.updatedAt = new Date();
        await this.productsRepository.save(product);
        processed++;
      } catch (error) {
        failed.push({ id, error: error instanceof Error ? error.message : 'Unknown error' });
      }
    }

    return { success: failed.length === 0, processed, failed };
  }
}
