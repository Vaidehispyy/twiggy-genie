import type { UserProfileView } from "../auth/store.js";
import type { DishRecord, RestaurantRecord } from "../db/catalogue.js";
import { budgetCapPaise, HIGH_VALUE_THRESHOLD_PAISE, normalizeAllergens, normalizeCity, paiseToRupees } from "../domain/constants.js";
import { checkDishAllergens, isDishAllowedForDiet, searchDiet } from "../domain/guardrails.js";
import type { CartItemRow, CartStore, PersistedCartState } from "./cart-store.js";
import { CITY_DEFAULT_COORDS, computeEta } from "./eta.js";
import { isRestaurantOpenAt } from "./hours.js";
import type { CatalogueStore } from "./store.js";

export type CartErrorCode =
  | "DISH_NOT_FOUND"
  | "RESTAURANT_NOT_FOUND"
  | "RESTAURANT_CLOSED"
  | "DIET_VIOLATION"
  | "ALLERGEN_CONFLICT"
  | "UNKNOWN_ALLERGENS"
  | "DELIVERY_UNAVAILABLE"
  | "INVALID_QUANTITY"
  | "ITEM_NOT_IN_CART"
  | "CART_CHANGED"
  | "INVALID_BUDGET"
  | "REQUEST_BUDGET_EXCEEDED"
  | "REQUEST_BUDGET_BELOW_SUBTOTAL";

export class CartError extends Error {
  constructor(
    public readonly code: CartErrorCode,
    message: string,
    public readonly statusCode: number,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CartError";
  }
}

export interface CartItemView {
  dishId: string;
  restaurantId: string;
  restaurantName: string;
  name: string;
  quantity: number;
  vegType: DishRecord["vegType"];
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[] | null;
  prepMinutes: number;
  unitPricePaise: number;
  unitPriceRupees: number;
  lineTotalPaise: number;
  lineTotalRupees: number;
}

export interface CartView {
  userId: string;
  restaurantId: string | null;
  restaurantName: string | null;
  revision: number;
  requestBudgetPaise: number | null;
  requestBudgetRupees: number | null;
  budgetExclusive: boolean;
  excludeAllergens: string[];
  diet: UserProfileView["diet"];
  items: CartItemView[];
  itemCount: number;
  subtotalPaise: number;
  subtotalRupees: number;
  exceedsProfileBudget: boolean;
  highValueRequiresReconfirm: boolean;
}

type ItemLimits = Partial<Pick<PersistedCartState, "requestBudgetPaise" | "budgetExclusive" | "excludeAllergens" | "requestDiet">>;

function restrictedProfile(user: UserProfileView, limits: ItemLimits) {
  return {
    ...user, diet: searchDiet(user.diet, limits.requestDiet),
    allergens: normalizeAllergens([...user.allergens, ...(limits.excludeAllergens ?? [])]),
  };
}

// Item edits may tighten the boundary, never raise or clear it.
function editLimits(current: PersistedCartState, input: ItemLimits) {
  const requestBudgetPaise = current.requestBudgetPaise === null
    ? input.requestBudgetPaise ?? null
    : Math.min(current.requestBudgetPaise, input.requestBudgetPaise ?? current.requestBudgetPaise);
  const budgetExclusive = requestBudgetPaise !== null && (
    (current.requestBudgetPaise === requestBudgetPaise && !!current.budgetExclusive) ||
    (input.requestBudgetPaise === requestBudgetPaise && !!input.budgetExclusive)
  );
  const excludeAllergens = normalizeAllergens([...(current.excludeAllergens ?? []), ...(input.excludeAllergens ?? [])]);
  const requestDiet = current.requestDiet ? searchDiet(current.requestDiet, input.requestDiet) : input.requestDiet;
  return { requestBudgetPaise, budgetExclusive, excludeAllergens, requestDiet };
}

function assertPositiveInteger(quantity: number): void {
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new CartError("INVALID_QUANTITY", "Quantity must be a positive integer", 400);
  }
}

export class CartService {
  constructor(
    private readonly carts: CartStore,
    private readonly catalogue: CatalogueStore,
    private readonly clock?: () => Date,
  ) {}

  private async lookupDishAndRestaurant(
    dishId: string,
  ): Promise<{ dish: DishRecord; restaurant: RestaurantRecord }> {
    const [dish] = await this.catalogue.getDishesByIds([dishId]);
    if (!dish) {
      throw new CartError("DISH_NOT_FOUND", `Dish ${dishId} does not exist`, 404, { dishId });
    }
    const restaurant = await this.catalogue.getRestaurantById(dish.restaurantId);
    if (!restaurant) {
      throw new CartError(
        "RESTAURANT_NOT_FOUND",
        `Restaurant ${dish.restaurantId} for dish ${dishId} was not found`,
        404,
        { dishId, restaurantId: dish.restaurantId },
      );
    }
    return { dish, restaurant };
  }

  private async loadDishMap(dishIds: string[]): Promise<Map<string, DishRecord>> {
    if (dishIds.length === 0) return new Map();
    const dishes = await this.catalogue.getDishesByIds([...new Set(dishIds)]);
    return new Map(dishes.map((dish) => [dish.id, dish]));
  }

  private assertDishSuitable(
    user: UserProfileView,
    dish: DishRecord,
    restaurant: RestaurantRecord,
    now?: Date,
  ): void {
    if (!isRestaurantOpenAt(restaurant, now ?? this.clock?.())) {
      throw new CartError(
        "RESTAURANT_CLOSED",
        `${restaurant.name} (${restaurant.id}) is currently closed`,
        409,
        { restaurantId: restaurant.id, dishId: dish.id },
      );
    }
    if (normalizeCity(restaurant.city) !== normalizeCity(user.city)) {
      throw new CartError("DELIVERY_UNAVAILABLE", `${restaurant.name} does not deliver to ${user.city}.`, 422);
    }
    if (!isDishAllowedForDiet(dish, user.diet)) {
      throw new CartError(
        "DIET_VIOLATION",
        `${dish.name} (${dish.id}) is not compatible with diet "${user.diet}"`,
        422,
        { dishId: dish.id, diet: user.diet, vegType: dish.vegType, jainFriendly: dish.jainFriendly },
      );
    }
    const allergenCheck = checkDishAllergens(dish, user.allergens);
    if (allergenCheck.blocked) {
      if (allergenCheck.reason === "unknown_allergens") {
        throw new CartError(
          "UNKNOWN_ALLERGENS",
          `${dish.name} (${dish.id}) has unknown allergen data and cannot be safely added for your profile`,
          422,
          { dishId: dish.id },
        );
      }
      throw new CartError(
        "ALLERGEN_CONFLICT",
        `${dish.name} (${dish.id}) contains blocked allergen(s): ${allergenCheck.conflicts.join(", ")}`,
        422,
        { dishId: dish.id, conflicts: allergenCheck.conflicts },
      );
    }
  }

  private async restaurantsFor(dishes: Map<string, DishRecord>) {
    const ids = new Set([...dishes.values()].map(d => d.restaurantId));
    return new Map(await Promise.all([...ids].map(async id => {
      const restaurant = await this.catalogue.getRestaurantById(id);
      if (!restaurant) throw new CartError("RESTAURANT_NOT_FOUND", `Restaurant ${id} is unavailable`, 404);
      return [id, restaurant] as const;
    })));
  }

  // Dish IDs are catalogue-wide primary keys, each referencing exactly one restaurant.
  private soleRestaurant(dishes: Map<string, DishRecord>) {
    const ids = new Set([...dishes.values()].map(d => d.restaurantId));
    return ids.size === 1 ? [...ids][0] : null;
  }

  private async computeSubtotalPaise(items: CartItemRow[], dishMap: Map<string, DishRecord>,
    check?: { user: UserProfileView; now?: Date }) {
    const restaurants = check && await this.restaurantsFor(dishMap);
    let total = 0;
    for (const item of items) {
      const dish = dishMap.get(item.dishId);
      if (!dish) {
        throw new CartError("DISH_NOT_FOUND", `Dish ${item.dishId} is no longer available`, 404);
      }
      if (check) this.assertDishSuitable(check.user, dish, restaurants!.get(dish.restaurantId)!, check.now);
      total += dish.pricePaise * item.quantity;
    }
    return total;
  }

  private assertWithinRequestBudget(
    subtotalPaise: number, requestBudgetPaise: number | null, exclusive = false,
    quote?: { currentSubtotalPaise: number; cartRevision: number; dishName: string },
  ): void {
    if (requestBudgetPaise !== null && subtotalPaise > budgetCapPaise(requestBudgetPaise, exclusive)) {
      const overLimitPaise = subtotalPaise - requestBudgetPaise;
      const limit = paiseToRupees(requestBudgetPaise);
      const projected = paiseToRupees(subtotalPaise);
      const reason = overLimitPaise === 0
        ? `The total must stay under ₹${limit}.`
        : `That’s ₹${paiseToRupees(overLimitPaise)} over your ₹${limit} limit.`;
      throw new CartError(
        "REQUEST_BUDGET_EXCEEDED",
        !quote
          ? `That change would bring your cart to ₹${projected}. ${reason}`
          : `Adding this dish would bring your total to ₹${projected}. ${reason} Your cart is still ₹${paiseToRupees(quote.currentSubtotalPaise)}.`,
        422,
        {
          ...quote,
          overLimitPaise,
          budgetExclusive: exclusive,
          projectedSubtotalPaise: subtotalPaise,
          projectedSubtotalRupees: paiseToRupees(subtotalPaise),
          requestBudgetPaise,
          requestBudgetRupees: paiseToRupees(requestBudgetPaise),
        },
      );
    }
  }

  private checkAddQuote(
    current: PersistedCartState, dish: DishRecord, currentSubtotalPaise: number,
    projectedSubtotalPaise: number, budget: Pick<PersistedCartState, "requestBudgetPaise" | "budgetExclusive">,
    requote: boolean,
  ): void {
    const quote = { currentSubtotalPaise, cartRevision: current.revision, dishName: dish.name };
    this.assertWithinRequestBudget(projectedSubtotalPaise, budget.requestBudgetPaise, budget.budgetExclusive, quote);
    if (requote) {
      throw new CartError("CART_CHANGED",
        `The updated total would be ₹${paiseToRupees(projectedSubtotalPaise)}. No increase is needed.`,
        409, { ...quote, projectedSubtotalPaise });
    }
  }

  private async buildCartView(user: UserProfileView, state: PersistedCartState): Promise<CartView> {
    const dishMap = await this.loadDishMap(state.items.map((item) => item.dishId));

    const restaurants = await this.restaurantsFor(dishMap);
    const items: CartItemView[] = state.items.map((row) => {
      const dish = dishMap.get(row.dishId);
      if (!dish) {
        throw new CartError("DISH_NOT_FOUND", `Dish ${row.dishId} no longer exists`, 404);
      }
      const lineTotalPaise = dish.pricePaise * row.quantity;
      return {
        dishId: dish.id,
        restaurantId: dish.restaurantId,
        restaurantName: restaurants.get(dish.restaurantId)!.name,
        name: dish.name,
        quantity: row.quantity,
        vegType: dish.vegType,
        jainFriendly: dish.jainFriendly,
        spiceLevel: dish.spiceLevel,
        allergens: dish.allergens,
        prepMinutes: dish.prepMinutes,
        unitPricePaise: dish.pricePaise,
        unitPriceRupees: paiseToRupees(dish.pricePaise),
        lineTotalPaise,
        lineTotalRupees: paiseToRupees(lineTotalPaise),
      };
    });

    const subtotalPaise = items.reduce((sum, item) => sum + item.lineTotalPaise, 0);
    const itemCount = items.reduce((sum, item) => sum + item.quantity, 0);

    const restrictions = restrictedProfile(user, state);
    return {
      userId: user.id,
      diet: restrictions.diet,
      excludeAllergens: restrictions.allergens,
      restaurantId: this.soleRestaurant(dishMap),
      restaurantName: restaurants.size === 1 ? items[0].restaurantName : null,
      revision: state.revision,
      budgetExclusive: state.budgetExclusive ?? false,
      requestBudgetPaise: state.requestBudgetPaise,
      requestBudgetRupees:
        state.requestBudgetPaise === null ? null : paiseToRupees(state.requestBudgetPaise),
      items,
      itemCount,
      subtotalPaise,
      subtotalRupees: paiseToRupees(subtotalPaise),
      exceedsProfileBudget:
        user.defaultBudgetPaise !== null && subtotalPaise > user.defaultBudgetPaise,
      highValueRequiresReconfirm: subtotalPaise > HIGH_VALUE_THRESHOLD_PAISE,
    };
  }

  async viewCart(user: UserProfileView): Promise<CartView> {
    const state = await this.carts.getCart(user.id);
    return this.buildCartView(user, state);
  }

  async addItem(
    user: UserProfileView,
    input: { dishId: string; quantity?: number; expectedRevision?: number; projectedPaise?: number;
      maxEtaMinutes?: number; userLocation?: { lat: number; lng: number } } & ItemLimits,
    options: { now?: Date } = {},
  ): Promise<CartView> {
    const quantity = input.quantity ?? 1;
    assertPositiveInteger(quantity);

    const nextState = await this.carts.updateCartAtomically(user.id, async (current) => {
      const { dish, restaurant } = await this.lookupDishAndRestaurant(input.dishId);
      const budget = editLimits(current, input);
      const restricted = restrictedProfile(user, budget);
      this.assertDishSuitable(restricted, dish, restaurant, options.now);
      if (input.maxEtaMinutes !== undefined) {
        const city = normalizeCity(restaurant.city);
        const origin = input.userLocation ?? (city && CITY_DEFAULT_COORDS[city]);
        if (!origin || computeEta(origin, restaurant, dish.prepMinutes).etaMinutes > input.maxEtaMinutes) {
          throw new CartError("DELIVERY_UNAVAILABLE", `${dish.name} cannot arrive within ${input.maxEtaMinutes} minutes.`, 422);
        }
      }

      const nextItems = current.items.map((item) => ({ ...item }));
      const existing = nextItems.find((item) => item.dishId === dish.id);
      if (existing) {
        existing.quantity += quantity;
      } else {
        nextItems.push({ dishId: dish.id, quantity });
      }

      const dishMap = await this.loadDishMap(current.items.map(item => item.dishId).filter(id => id !== dish.id));
      dishMap.set(dish.id, dish);
      const subtotalPaise = await this.computeSubtotalPaise(current.items, dishMap, { user: restricted, ...options });
      const projected = subtotalPaise + dish.pricePaise * quantity;
      this.checkAddQuote(current, dish, subtotalPaise, projected, budget,
        (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) ||
        (input.projectedPaise !== undefined && input.projectedPaise !== projected));

      const next: PersistedCartState = {
        userId: user.id,
        restaurantId: this.soleRestaurant(dishMap),
        revision: current.revision + 1,
        ...budget,
        items: nextItems,
      };
      return { next, result: next };
    });

    return this.buildCartView(user, nextState);
  }

  async setQuantity(
    user: UserProfileView,
    input: { dishId: string; quantity: number } & ItemLimits,
    options: { now?: Date } = {},
  ): Promise<CartView> {
    if (!Number.isInteger(input.quantity) || input.quantity < 0) {
      throw new CartError("INVALID_QUANTITY", "Quantity must be a non-negative integer", 400);
    }
    if (input.quantity === 0) {
      return this.removeItem(user, { dishId: input.dishId });
    }

    const nextState = await this.carts.updateCartAtomically(user.id, async (current) => {
      const target = current.items.find((item) => item.dishId === input.dishId);
      if (!target) {
        throw new CartError(
          "ITEM_NOT_IN_CART",
          `Dish ${input.dishId} is not in your cart`,
          404,
          { dishId: input.dishId },
        );
      }

      const nextItems = current.items.map((item) =>
        item.dishId === input.dishId ? { ...item, quantity: input.quantity } : { ...item },
      );

      const dishMap = await this.loadDishMap(nextItems.map((item) => item.dishId));
      const budget = editLimits(current, input);
      // A closed kitchen must not trap a multi-portion line behind the minus button.
      const subtotalPaise = await this.computeSubtotalPaise(nextItems, dishMap,
        input.quantity < target.quantity ? undefined : { user: restrictedProfile(user, budget), ...options });
      this.assertWithinRequestBudget(subtotalPaise, budget.requestBudgetPaise, budget.budgetExclusive);

      const next: PersistedCartState = {
        userId: user.id,
        restaurantId: this.soleRestaurant(dishMap),
        revision: current.revision + 1,
        ...budget,
        items: nextItems,
      };
      return { next, result: next };
    });

    return this.buildCartView(user, nextState);
  }

  async removeItem(user: UserProfileView, input: { dishId: string }): Promise<CartView> {
    const nextState = await this.carts.updateCartAtomically(user.id, async (current) => {
      const exists = current.items.some((item) => item.dishId === input.dishId);
      if (!exists) {
        throw new CartError(
          "ITEM_NOT_IN_CART",
          `Dish ${input.dishId} is not in your cart`,
          404,
          { dishId: input.dishId },
        );
      }

      const nextItems = current.items.filter((item) => item.dishId !== input.dishId);
      const isEmpty = nextItems.length === 0;

      const next: PersistedCartState = {
        ...(!isEmpty && current),
        userId: user.id,
        restaurantId: this.soleRestaurant(await this.loadDishMap(nextItems.map(i => i.dishId))),
        revision: current.revision + 1,
        requestBudgetPaise: isEmpty ? null : current.requestBudgetPaise,
        budgetExclusive: !isEmpty && !!current.budgetExclusive,
        items: nextItems,
      };
      return { next, result: next };
    });

    return this.buildCartView(user, nextState);
  }

  /**
   * Atomic replacement: validates the target dish, restaurant compatibility, and
   * active request budget BEFORE changing the cart. On any failure, the original
   * dish, quantity, and revision remain completely untouched.
   */
  async replaceItem(
    user: UserProfileView,
    input: { fromDishId: string; toDishId: string; quantity?: number; expectedRevision?: number } & ItemLimits,
    options: { now?: Date } = {},
  ): Promise<CartView> {
    if (input.quantity !== undefined) {
      assertPositiveInteger(input.quantity);
    }

    const nextState = await this.carts.updateCartAtomically(user.id, async (current) => {
      if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
        throw new CartError("CART_CHANGED", "Your basket changed. Check it before retrying the swap.", 409);
      }
      const { dish: newDish } = await this.lookupDishAndRestaurant(input.toDishId);
      const existingFrom = current.items.find((item) => item.dishId === input.fromDishId);
      if (!existingFrom) {
        throw new CartError(
          "ITEM_NOT_IN_CART",
          `Dish ${input.fromDishId} is not in your cart`,
          404,
          { dishId: input.fromDishId },
        );
      }

      const remaining = current.items.filter((item) => item.dishId !== input.fromDishId);
      const replacementQty = input.quantity ?? existingFrom.quantity;
      const nextItems = remaining.map((item) => ({ ...item }));
      const existingTarget = nextItems.find((item) => item.dishId === newDish.id);
      if (existingTarget) {
        existingTarget.quantity += replacementQty;
      } else {
        nextItems.push({ dishId: newDish.id, quantity: replacementQty });
      }

      const dishMap = await this.loadDishMap(nextItems.map((item) => item.dishId));
      const budget = editLimits(current, input);
      const subtotalPaise = await this.computeSubtotalPaise(nextItems, dishMap, {
        user: restrictedProfile(user, budget), ...options,
      });
      this.assertWithinRequestBudget(subtotalPaise, budget.requestBudgetPaise, budget.budgetExclusive);

      const next: PersistedCartState = {
        userId: user.id,
        restaurantId: this.soleRestaurant(dishMap),
        revision: current.revision + 1,
        ...budget,
        items: nextItems,
      };
      return { next, result: next };
    });

    return this.buildCartView(user, nextState);
  }

  /**
   * Deliberately revises (or clears with `null`) the cart's explicit per-request
   * budget limit (e.g., when a user says "actually, raise my budget to ₹600").
   */
  async setRequestBudget(
    user: UserProfileView,
    requestBudgetPaise: number | null,
    options: {
      raiseOnly?: boolean;
      expectedRevision?: number;
      proposal?: { dishId: string; quantity: number; projectedPaise: number; checkOnly?: boolean };
    } = {},
  ): Promise<CartView> {
    if (requestBudgetPaise !== null &&
        (!Number.isInteger(requestBudgetPaise) || requestBudgetPaise < 1 || requestBudgetPaise > 2147483647)) {
      throw new CartError("INVALID_BUDGET", "Enter a positive amount up to ₹21474836.47 with at most two decimal places.", 422);
    }
    const nextState = await this.carts.updateCartAtomically(user.id, async (current) => {
      const stale = options.expectedRevision !== undefined && options.expectedRevision !== current.revision;
      const proposal = options.proposal;
      const dishMap = await this.loadDishMap(current.items.map(item => item.dishId));
      const subtotalPaise = await this.computeSubtotalPaise(current.items, dishMap);
      if (proposal) {
        assertPositiveInteger(proposal.quantity);
        const { dish, restaurant } = await this.lookupDishAndRestaurant(proposal.dishId);
        this.assertDishSuitable(restrictedProfile(user, current), dish, restaurant);
        const projected = subtotalPaise + dish.pricePaise * proposal.quantity;
        // Requote under the same cart lock. Never apply a stale suggested maximum.
        if (proposal.checkOnly || stale || projected !== proposal.projectedPaise) {
          this.checkAddQuote(current, dish, subtotalPaise, projected, current, true);
        }
      } else if (stale) {
        throw new CartError("CART_CHANGED", "Your cart changed. Check the new total and edit the limit again.", 409);
      }
      if (options.raiseOnly && (requestBudgetPaise === null || !current.items.length ||
          (current.requestBudgetPaise !== null && requestBudgetPaise <= budgetCapPaise(current.requestBudgetPaise, current.budgetExclusive)))) {
        throw new CartError("INVALID_BUDGET", "Choose a higher limit for your current basket.", 422);
      }
      if (requestBudgetPaise !== null && requestBudgetPaise < subtotalPaise) {
        throw new CartError(
          "REQUEST_BUDGET_BELOW_SUBTOTAL",
          `Remove ₹${paiseToRupees(subtotalPaise - requestBudgetPaise)} from your cart before saving this limit.`,
          422,
          { currentSubtotalPaise: subtotalPaise, requestedBudgetPaise: requestBudgetPaise },
        );
      }

      const next: PersistedCartState = {
        ...current,
        revision: current.revision + 1,
        requestBudgetPaise,
        budgetExclusive: false,
      };
      return { next, result: next };
    });

    return this.buildCartView(user, nextState);
  }
}
