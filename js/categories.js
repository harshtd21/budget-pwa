var App = App || {};

App.categories = {
  INCOME: ["Salary", "Gift"],
  EVERYDAY: ["Dining out", "Food & Groceries", "Travel", "Apparel", "Entertainment", "Loan Repayment", "Rent", "Investments", "Gift", "Household", "Health"],
  TRIP: ["Travel Tickets", "Event Tickets", "Stay", "Food", "Shopping", "Travel"],
  MODES: ["UPI", "Credit Card", "Debit Card", "Cash"],
  LOAN_TYPES: ["Home", "Vehicle", "Others"],
  ACCOUNT_TYPES: ["Savings", "Current"],

  // One-time, idempotent fixups for categories that were renamed after some
  // users may already have data using the old name. Safe to run on every boot.
  RENAMES: { "Dining": "Dining out" },

  runMigrations: function () {
    var RENAMES = App.categories.RENAMES;
    return App.db.getAllTransactions().then(function (all) {
      var toUpdate = all.filter(function (t) { return t.type === "expense" && RENAMES[t.category]; });
      return Promise.all(
        toUpdate.map(function (t) {
          t.category = RENAMES[t.category];
          return App.db.updateTransaction(t);
        })
      );
    }).then(function () {
      var oldNames = Object.keys(RENAMES);
      return Promise.all(
        oldNames.map(function (oldName) {
          return App.db.getBudget(oldName).then(function (b) {
            if (!b) return;
            return App.db.deleteBudget(oldName).then(function () {
              return App.db.setBudget(RENAMES[oldName], b.amount);
            });
          });
        })
      );
    });
  },

  // Expense categories depend on expenseType: Everyday is the base list plus
  // every Short-term EMI/Loan name plus any user-created custom categories for
  // that type; Trip is its fixed list plus custom Trip categories. The special
  // "Others" chip (user types a name) is added by the form itself, not here.
  expenseCategoriesAsync: function (expenseType) {
    return App.db.getAllCustomCategories().then(function (allCustom) {
      var customNames = allCustom
        .filter(function (c) { return c.expenseType === expenseType; })
        .map(function (c) { return c.name; });

      if (expenseType === "Trip") {
        return App.categories.TRIP.concat(customNames);
      }
      return Promise.all([App.db.getAllShortTermEmis(), App.db.getAllLoans(), App.db.getAllInvestments()]).then(function (r) {
        var emiNames = r[0].map(function (e) { return e.name; });
        var loanNames = r[1].map(function (l) { return l.name; });
        var investmentNames = r[2].map(function (i) { return i.name; });
        return App.categories.EVERYDAY.concat(emiNames, loanNames, investmentNames, customNames);
      });
    });
  },

  // Given free text typed into the "Others" field, either reuses an existing
  // category with the same name (case-insensitive) or persists it as a new
  // custom category for that expense type so it's offered again next time.
  // `recurring`, if set on a new or existing custom category, flags it to be
  // surfaced as a suggested chip in the category picker going forward.
  resolveOrCreateCustomCategory: function (name, expenseType, recurring) {
    var trimmed = name.trim();
    return Promise.all([App.categories.expenseCategoriesAsync(expenseType), App.db.getAllCustomCategories()]).then(function (r) {
      var list = r[0], allCustom = r[1];
      var lower = trimmed.toLowerCase();
      var existing = list.find(function (c) { return c.toLowerCase() === lower; });
      if (existing) {
        if (recurring) {
          var customRecord = allCustom.find(function (c) { return c.expenseType === expenseType && c.name.toLowerCase() === lower; });
          if (customRecord && !customRecord.recurring) {
            customRecord.recurring = true;
            return App.db.addCustomCategory(customRecord).then(function () { return existing; });
          }
        }
        return existing;
      }
      var record = { id: App.utils.uuid(), name: trimmed, expenseType: expenseType, recurring: !!recurring, createdAt: new Date().toISOString() };
      return App.db.addCustomCategory(record).then(function () { return trimmed; });
    });
  },

  // Custom category names flagged recurring for the given expense type —
  // surfaced as suggested chips at the front of the category picker.
  recurringNames: function (expenseType) {
    return App.db.getAllCustomCategories().then(function (allCustom) {
      return allCustom.filter(function (c) { return c.expenseType === expenseType && c.recurring; }).map(function (c) { return c.name; });
    });
  },

  // Distinct trip place names used on past Trip expenses, for the place
  // autocomplete suggestion list.
  allTripPlaces: function () {
    return App.db.getAllTransactions().then(function (all) {
      var set = {};
      all.forEach(function (t) {
        if (t.type === "expense" && t.expenseType === "Trip" && t.place) set[t.place] = true;
      });
      return Object.keys(set).sort();
    });
  },

  // Bundles everything the expense form's category area needs for a given
  // expense type in one call: the selectable category list, which of them
  // are recurring suggestions, and the trip-place autocomplete list.
  expenseFormContext: function (expenseType) {
    return Promise.all([
      App.categories.expenseCategoriesAsync(expenseType),
      App.categories.recurringNames(expenseType),
      App.categories.allTripPlaces(),
    ]).then(function (r) {
      return { categories: r[0], recurring: r[1], tripPlaces: r[2] };
    });
  },

  // Validates a proposed loan/EMI/investment name doesn't collide with the
  // base category lists or another loan/EMI/investment/custom category
  // (case-insensitive), so the category-based link stays unambiguous.
  isNameAvailable: function (name, excludeId) {
    var lower = name.trim().toLowerCase();
    var baseLists = App.categories.EVERYDAY.concat(App.categories.TRIP);
    if (baseLists.some(function (c) { return c.toLowerCase() === lower; })) return Promise.resolve(false);
    return Promise.all([
      App.db.getAllShortTermEmis(),
      App.db.getAllLoans(),
      App.db.getAllInvestments(),
      App.db.getAllCustomCategories(),
    ]).then(function (r) {
      var nameCollision = r[0].concat(r[1], r[2]).some(function (item) {
        return item.id !== excludeId && item.name.toLowerCase() === lower;
      });
      var customCollision = r[3].some(function (c) { return c.name.toLowerCase() === lower; });
      return !nameCollision && !customCollision;
    });
  },

  // Shared by Loans/EMIs/Investments: when one of those is renamed, moves its
  // linked transactions' category string and any budget record over to the
  // new name so the category-based link isn't broken.
  cascadeRenameCategory: function (oldName, newName) {
    var renameTransactions = App.db.getAllTransactions().then(function (all) {
      var toUpdate = all.filter(function (t) { return t.type === "expense" && t.category === oldName; });
      return Promise.all(
        toUpdate.map(function (t) {
          t.category = newName;
          return App.db.updateTransaction(t);
        })
      );
    });
    var renameBudget = App.db.getBudget(oldName).then(function (b) {
      if (!b) return;
      return App.db.deleteBudget(oldName).then(function () {
        return App.db.setBudget(newName, b.amount);
      });
    });
    return Promise.all([renameTransactions, renameBudget]);
  },
};
